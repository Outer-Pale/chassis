import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createLifecycle } from "@outer-pale/chassis-core";
import { createDb, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import { startTestKafka, startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestKafka, TestPostgres } from "@outer-pale/chassis-testing";
import { startEvents } from "../src/index.js";
import { startEventsWith } from "../src/runtime.js";
import type { StartEventsHooks, StartEventsOptions } from "../src/runtime.js";
import type { SubscribeOptions, Subscription } from "../src/consumer/subscribe.js";
import { manualClock } from "./helpers/clock.js";
import { makeEnvelope, produce } from "./helpers/produce.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function waitFor(what: string, check: () => Promise<boolean> | boolean, timeoutMs = 60_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const fakeDb = {} as Db;
const handler = { topic: "ev.sample.example", type: "sample.example.created.v1", schemas: "/nowhere", handle: async () => undefined };
const oneSub = { subscriber: "sample.main", topics: ["ev.sample.example"], handlers: [handler] };

/** A subscription that connects when told to, and records what `subscribe` was given. */
function fake(): { hooks: StartEventsHooks; calls: SubscribeOptions[]; subs: { start: () => Promise<void>; stopped: boolean; end: () => void }[]; failStart: { on: boolean } } {
  const calls: SubscribeOptions[] = [];
  const subs: { start: () => Promise<void>; stopped: boolean; end: () => void }[] = [];
  const failStart = { on: false };
  const hooks: StartEventsHooks = {
    reconnectDelayMs: () => 5,
    subscribe(options: SubscribeOptions): Subscription {
      calls.push(options);
      let end!: () => void;
      const closed = new Promise<void>((resolve) => (end = resolve));
      const s = {
        stopped: false,
        end,
        start: async () => {
          if (failStart.on) throw new Error("connect ECONNREFUSED kafka:9092");
        },
      };
      subs.push(s);
      return {
        closed,
        start: s.start,
        async stop() {
          s.stopped = true;
          end();
        },
      };
    },
  };
  return { hooks, calls, subs, failStart };
}

describe("startEvents wiring", () => {
  const dirs: string[] = [];
  const running: { stop(): Promise<void> }[] = [];
  const secret = (text: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "kafka-secret-"));
    dirs.push(dir);
    const file = join(dir, "kafka-password");
    writeFileSync(file, text);
    return file;
  };
  const run = (options: StartEventsOptions, hooks: StartEventsHooks): { stop(): Promise<void> } => {
    const r = startEventsWith(options, hooks);
    running.push(r);
    return r;
  };
  afterEach(async () => {
    await Promise.all(running.splice(0).map((r) => r.stop()));
    delete process.env["KAFKA_PASSWORD"];
  });
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it("no subscriptions, no connection: nothing is read, connected or registered", async () => {
    const lifecycle = createLifecycle();
    const f = fake();
    const r = startEventsWith({ service: "sample", db: fakeDb, lifecycle, settings: { passwordFile: "/nonexistent/kafka-password" }, subscriptions: [] }, f.hooks);
    expect(f.calls).toEqual([]);
    expect(lifecycle.readinessChecks()).toEqual([]);
    expect(lifecycle.drainers()).toEqual([]);
    await r.stop();
  });

  it("kafka password from file: the file is read, an env var named KAFKA_PASSWORD is ignored", async () => {
    process.env["KAFKA_PASSWORD"] = "from-env";
    const f = fake();
    run({ service: "sample", db: fakeDb, lifecycle: createLifecycle(), settings: { passwordFile: secret("from-file") }, subscriptions: [oneSub] }, f.hooks);
    await waitFor("subscribe", () => f.calls.length === 1);
    expect(f.calls[0]?.kafka).toEqual({ brokers: ["kafka:9092"], clientId: "svc-sample", username: "svc-sample", password: "from-file" });
    expect(JSON.stringify(f.calls[0]?.kafka)).not.toContain("from-env");
  });

  it("a missing password file fails start-up loudly, naming the path and nothing secret", () => {
    const f = fake();
    expect(() => startEventsWith({ service: "sample", db: fakeDb, lifecycle: createLifecycle(), settings: { passwordFile: "/nonexistent/kafka-password" }, subscriptions: [oneSub] }, f.hooks)).toThrow(/kafka-password/);
  });

  it("brokers and username can be set, and the subscription's own options pass through", async () => {
    const f = fake();
    run({ service: "sample", db: fakeDb, lifecycle: createLifecycle(), settings: { brokers: ["k1:9092", "k2:9092"], username: "svc-other", passwordFile: secret("pw") }, subscriptions: [{ ...oneSub, retryDelayMs: 7 }] }, f.hooks);
    await waitFor("subscribe", () => f.calls.length === 1);
    expect(f.calls[0]).toMatchObject({ subscriber: "sample.main", topics: ["ev.sample.example"], retryDelayMs: 7, kafka: { brokers: ["k1:9092", "k2:9092"], username: "svc-other" } });
  });

  it("kafka readiness is informational, fails while Kafka is unreachable and recovers by itself", async () => {
    const f = fake();
    f.failStart.on = true;
    const lifecycle = createLifecycle();
    run({ service: "sample", db: fakeDb, lifecycle, settings: { passwordFile: secret("pw") }, subscriptions: [oneSub] }, f.hooks);
    const [check] = lifecycle.readinessChecks();
    expect(check).toMatchObject({ name: "kafka", informational: true });
    await waitFor("a second attempt", () => f.calls.length >= 2);
    expect(await check!.check()).toEqual(expect.stringContaining("cannot start"));
    f.failStart.on = false;
    await waitFor("ready", async () => (await check!.check()) === true);
  });

  it("a consumer that ends is started again", async () => {
    const f = fake();
    const lifecycle = createLifecycle();
    run({ service: "sample", db: fakeDb, lifecycle, settings: { passwordFile: secret("pw") }, subscriptions: [oneSub] }, f.hooks);
    await waitFor("first up", () => f.subs.length === 1 && f.calls.length === 1);
    f.subs[0]!.end();
    await waitFor("restarted", () => f.calls.length === 2);
    await waitFor("ready again", async () => (await lifecycle.readinessChecks()[0]!.check()) === true);
  });

  it("the drainer stops every consumer, and stopping twice is harmless", async () => {
    const f = fake();
    const lifecycle = createLifecycle();
    run({ service: "sample", db: fakeDb, lifecycle, settings: { passwordFile: secret("pw") }, subscriptions: [oneSub, { ...oneSub, subscriber: "sample.other" }] }, f.hooks);
    await waitFor("both up", () => f.subs.length === 2);
    await sleep(20);
    await Promise.all(lifecycle.drainers().map((d) => d()));
    await lifecycle.drainers()[0]!();
    expect(f.subs.map((s) => s.stopped)).toEqual([true, true]);
  });

  it("a drain does not wait for a start that never answers", async () => {
    const lifecycle = createLifecycle();
    const hooks: StartEventsHooks = {
      subscribe: () => ({ start: () => new Promise<void>(() => undefined), stop: async () => undefined, closed: new Promise<void>(() => undefined) }),
    };
    run({ service: "sample", db: fakeDb, lifecycle, settings: { passwordFile: secret("pw") }, subscriptions: [oneSub] }, hooks);
    await sleep(20);
    await Promise.race([Promise.all(lifecycle.drainers().map((d) => d())), sleep(2000).then(() => Promise.reject(new Error("drain hung")))]);
  });
});

describe("startEvents on a real Kafka (CI)", () => {
  let pg: TestPostgres;
  let kafka: TestKafka;
  let db: Db;
  let dir: string;
  let schemasDir: string;
  let n = 0;
  const running: { stop(): Promise<void> }[] = [];

  beforeAll(async () => {
    [pg, kafka] = await Promise.all([startTestPostgres({ services: ["sample"] }), startTestKafka()]);
    dir = mkdtempSync(join(tmpdir(), "runtime-"));
    schemasDir = mkdtempSync(join(tmpdir(), "runtime-schemas-"));
    mkdirSync(join(dir, "migrations"));
    const settings = { host: pg.host, port: pg.port, poolMax: 4, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
    await migrate({ service: "sample", settings, password: pg.password, serviceDir: dir });
    db = createDb({ service: "sample", settings, password: pg.password });
  }, 300_000);

  afterAll(async () => {
    await Promise.all(running.map((r) => r.stop()));
    await db?.destroy();
    await Promise.all([pg?.stop(), kafka?.stop()]);
    for (const d of [dir, schemasDir]) if (d) rmSync(d, { recursive: true, force: true });
  }, 120_000);

  async function fresh(): Promise<{ topic: string; type: string; subscriber: string }> {
    n += 1;
    const type = `sample.r${n}.created.v1`;
    mkdirSync(join(schemasDir, type));
    writeFileSync(join(schemasDir, type, "1.json"), JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" }));
    await kafka.createTopic(`ev.sample.r${n}`, 1);
    return { topic: `ev.sample.r${n}`, type, subscriber: `sample.r${n}` };
  }
  const committedCount = async (group: string, topic: string): Promise<number> => {
    try {
      const out = await kafka.exec(["/opt/kafka/bin/kafka-consumer-groups.sh", "--bootstrap-server", "localhost:9094", "--describe", "--group", group]);
      return out.split("\n").reduce((t, line) => {
        const cols = line.trim().split(/\s+/);
        return cols[1] === topic ? t + (Number(cols[3]) || 0) : t;
      }, 0);
    } catch {
      return 0;
    }
  };

  it("consumes as configured: a produced record reaches the handler and its offset is committed", async () => {
    const { topic, type, subscriber } = await fresh();
    const lifecycle = createLifecycle();
    const seen: string[] = [];
    const r = startEventsWith(
      {
        service: "sample",
        db,
        lifecycle,
        settings: { brokers: [kafka.bootstrap] },
        subscriptions: [{ subscriber, topics: [topic], handlers: [{ topic, type, schemas: schemasDir, handle: async (_trx, m) => void seen.push(m.envelope.id) }], retries: { clock: manualClock() } }],
      },
      { plaintext: true },
    );
    running.push(r);
    const envelope = makeEnvelope({ type, tenantid: "00000000-0000-4000-8000-000000000001" });
    await produce(kafka.bootstrap, topic, [{ envelope }]);
    await waitFor("the handler", () => seen.length === 1, 90_000);
    await waitFor("the offset", async () => (await committedCount(subscriber, topic)) === 1, 30_000);
    expect(await lifecycle.readinessChecks()[0]!.check()).toBe(true);
  }, 300_000);

  it("drain finishes the record in progress: its commits happen and no further record is taken", async () => {
    const { topic, type, subscriber } = await fresh();
    const lifecycle = createLifecycle();
    const handled: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const inHandler = new Promise<void>((resolve) => (entered = resolve));
    const r = startEventsWith(
      {
        service: "sample",
        db,
        lifecycle,
        settings: { brokers: [kafka.bootstrap] },
        subscriptions: [
          {
            subscriber,
            topics: [topic],
            handlers: [
              {
                topic,
                type,
                schemas: schemasDir,
                handle: async (_trx, m) => {
                  entered();
                  await gate;
                  handled.push(m.envelope.id);
                },
              },
            ],
            retries: { clock: manualClock() },
          },
        ],
      },
      { plaintext: true },
    );
    running.push(r);
    const tenant = "00000000-0000-4000-8000-000000000002";
    const first = makeEnvelope({ type, tenantid: tenant });
    const second = makeEnvelope({ type, tenantid: tenant });
    await produce(kafka.bootstrap, topic, [{ envelope: first }]);
    await inHandler;
    lifecycle.startDrain();
    const draining = Promise.all(lifecycle.drainers().map((d) => d()));
    await produce(kafka.bootstrap, topic, [{ envelope: second }]);
    await sleep(500);
    release();
    const started = Date.now();
    await draining;
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(handled).toEqual([first.id]);
    expect(await pg.admin(`select count(*) from chassis_inbox where subscriber = '${subscriber}'`, "sample")).toBe("1");
    expect(await committedCount(subscriber, topic)).toBe(1);
  }, 300_000);

  it("an unreachable broker does not block start-up, and is only reported informationally", async () => {
    const { topic, type, subscriber } = await fresh();
    const lifecycle = createLifecycle();
    const r = startEvents({
      service: "sample",
      db,
      lifecycle,
      settings: { brokers: ["127.0.0.1:1"], passwordFile: (() => { const f = join(dir, "pw"); writeFileSync(f, "pw"); return f; })() },
      subscriptions: [{ subscriber, topics: [topic], handlers: [{ topic, type, schemas: schemasDir, handle: async () => undefined }] }],
    });
    running.push(r);
    const [check] = lifecycle.readinessChecks();
    expect(check?.informational).toBe(true);
    expect(typeof (await check!.check())).toBe("string");
    await r.stop();
  }, 60_000);
});
