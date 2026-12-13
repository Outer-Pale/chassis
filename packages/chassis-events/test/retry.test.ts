import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { metrics } from "@opentelemetry/api";
import type { MeterProvider } from "@opentelemetry/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import type { ChassisLogger, PlatformIndex } from "@outer-pale/chassis-core";
import { startTestKafka, startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestKafka, TestPostgres } from "@outer-pale/chassis-testing";
import { EVENT_CODES, MAX_ATTEMPTS, RETRY_SCHEDULE_MS } from "../src/index.js";
import type { Handler } from "../src/index.js";
import { jittered, waitAfter } from "../src/consumer/retry.js";
import { subscribeWith } from "../src/consumer/subscribe.js";
import type { Subscription } from "../src/consumer/subscribe.js";
import { manualClock } from "./helpers/clock.js";
import type { ManualClock } from "./helpers/clock.js";
import { makeEnvelope, produce } from "./helpers/produce.js";

const SCHEMA = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", required: ["name"], properties: { name: { type: "string" } } };

// A meter provider the test can read: every observable gauge callback is kept, so a collection can be run by hand.
interface Observation {
  value: number;
  attributes: Record<string, unknown>;
}
const gaugeCallbacks: ((result: { observe(value: number, attributes?: Record<string, unknown>): void }) => unknown)[] = [];
async function readGauge(subscriber: string): Promise<number | undefined> {
  const seen: Observation[] = [];
  for (const callback of [...gaugeCallbacks]) await callback({ observe: (value, attributes = {}) => void seen.push({ value, attributes }) });
  return seen.find((o) => o.attributes.subscriber === subscriber)?.value;
}

let pg: TestPostgres;
let kafka: TestKafka;
let emptyService: string;
let schemasDir: string;
let db: Db;
const subs: Subscription[] = [];
let n = 0;

const q = (text: string): Promise<string> => pg.admin(text, "sample");
const count = async (table: string, where = "true"): Promise<number> => Number(await q(`select count(*) from ${table} where ${where}`));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(what: string, check: () => Promise<boolean> | boolean, timeoutMs = 90_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface Logged {
  level: "warn" | "error";
  message: string;
  fields: Record<string, unknown>;
}

interface Run {
  sub: Subscription;
  clock: ManualClock;
  logs: Logged[];
  reports: Record<string, unknown>[];
}

async function fresh(): Promise<{ topic: string; type: string; subscriber: string; tenant: string }> {
  n += 1;
  const topic = `ev.sample.r${n}`;
  const type = `sample.r${n}.created.v1`;
  mkdirSync(join(schemasDir, type), { recursive: true });
  writeFileSync(join(schemasDir, type, "1.json"), JSON.stringify(SCHEMA));
  await kafka.createTopic(topic, 1);
  return { topic, type, subscriber: `sample.r${n}`, tenant: randomUUID() };
}

/** A consumer with a manual clock and a fixed random source (0.5: no jitter), so a wait is exactly the schedule's. */
async function run(
  f: { topic: string; type: string; subscriber: string },
  handle: Handler,
  extra: { topics?: string[]; platformIndex?: PlatformIndex; handlers?: { topic: string; type: string; handle: Handler }[]; clock?: ManualClock } = {},
): Promise<Run> {
  const logs: Logged[] = [];
  const reports: Record<string, unknown>[] = [];
  const clock = extra.clock ?? manualClock();
  const reportLogger = { error: (fields: Record<string, unknown>) => void reports.push(fields) } as unknown as ChassisLogger;
  const sub = subscribeWith(
    {
      db,
      subscriber: f.subscriber,
      topics: extra.topics ?? [f.topic],
      handlers: (extra.handlers ?? [{ topic: f.topic, type: f.type, handle }]).map((h) => ({ ...h, schemas: schemasDir })),
      ...(extra.platformIndex === undefined ? {} : { platformIndex: extra.platformIndex }),
      kafka: { brokers: [kafka.bootstrap] },
      retryDelayMs: 50,
      retries: { clock, random: () => 0.5 },
      reportLogger,
      logger: {
        warn: (message, fields = {}) => void logs.push({ level: "warn", message, fields }),
        error: (message, fields = {}) => void logs.push({ level: "error", message, fields }),
      },
    },
    {},
  );
  subs.push(sub);
  await sub.start();
  return { sub, clock, logs, reports };
}

const rec = (f: { type: string; tenant: string }, key: string): { envelope: ReturnType<typeof makeEnvelope>; data: unknown } => ({
  envelope: makeEnvelope({ type: f.type, tenantid: f.tenant, source: "sample", subject: key }),
  data: { name: "n" },
});

const parked = (f: { subscriber: string }, extra = ""): Promise<number> => count("chassis_parked", `subscriber = '${f.subscriber}' ${extra}`);
const attemptsOf = async (f: { subscriber: string }): Promise<number> => Number(await q(`select coalesce(max(attempts), 0) from chassis_parked where subscriber = '${f.subscriber}'`));

beforeAll(async () => {
  const provider = {
    getMeter: () => ({
      createObservableGauge: () => ({
        addCallback: (cb: (typeof gaugeCallbacks)[number]) => void gaugeCallbacks.push(cb),
        removeCallback: (cb: (typeof gaugeCallbacks)[number]) => {
          const at = gaugeCallbacks.indexOf(cb);
          if (at >= 0) gaugeCallbacks.splice(at, 1);
        },
      }),
      // The pool also reports its usage (M25); this test reads only the parked gauge.
      createObservableUpDownCounter: () => ({ addCallback: () => {}, removeCallback: () => {} }),
    }),
  };
  metrics.setGlobalMeterProvider(provider as unknown as MeterProvider);
  [pg, kafka] = await Promise.all([startTestPostgres({ services: ["sample"] }), startTestKafka()]);
  emptyService = mkdtempSync(join(tmpdir(), "retry-"));
  schemasDir = mkdtempSync(join(tmpdir(), "retry-schemas-"));
  mkdirSync(join(emptyService, "migrations"));
  const settings = { host: pg.host, port: pg.port, poolMax: 6, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir: emptyService });
  db = createDb({ service: "sample", settings, password: pg.password });
}, 300_000);

afterAll(async () => {
  await Promise.all(subs.map((s) => s.stop()));
  await db?.destroy();
  await Promise.all([pg?.stop(), kafka?.stop()]);
  if (emptyService) rmSync(emptyService, { recursive: true, force: true });
  if (schemasDir) rmSync(schemasDir, { recursive: true, force: true });
}, 120_000);

describe("retries of parked keys", () => {
  it("retried after 1 s and handled", async () => {
    const f = await fresh();
    let failing = true;
    const ran: string[] = [];
    const r = await run(f, async (_trx, m) => {
      if (failing) throw new Error("down");
      ran.push(m.envelope.id);
    });
    const a = rec(f, "A");
    await produce(kafka.bootstrap, f.topic, [a]);
    await waitFor("the record to be parked", async () => (await parked(f)) === 1);
    await waitFor("a retry to be scheduled", () => r.clock.waits.length === 1);
    expect(r.clock.waits).toEqual([1000]);
    failing = false;
    r.clock.advance(1000);
    await waitFor("the retry to handle the record", async () => (await parked(f)) === 0);
    expect(ran).toEqual([a.envelope.id]);
    expect(await count("chassis_inbox", `subscriber = '${f.subscriber}' and id = '${a.envelope.id}'`)).toBe(1);
    // The one report is the first park's; the retry that worked made none.
    expect(r.reports.length).toBe(1);
  }, 180_000);

  it("retries on the schedule, then exhausted", async () => {
    const f = await fresh();
    let calls = 0;
    const r = await run(f, async () => {
      calls += 1;
      throw new Error("still down");
    });
    await produce(kafka.bootstrap, f.topic, [rec(f, "A")]);
    await waitFor("the first park", async () => (await attemptsOf(f)) === 1);
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt += 1) {
      await waitFor(`the wait after attempt ${attempt}`, () => r.clock.waits.length === attempt);
      r.clock.advance(RETRY_SCHEDULE_MS[attempt - 1]!);
      await waitFor(`attempt ${attempt + 1}`, async () => (await attemptsOf(f)) === attempt + 1);
      // Retries make no report of their own: only the first park's, until the last attempt.
      if (attempt + 1 < MAX_ATTEMPTS) expect(r.reports.length).toBe(1);
    }
    expect(r.clock.waits).toEqual([1000, 5000, 30000, 120000]);
    expect(calls).toBe(MAX_ATTEMPTS);
    await waitFor("the exhaustion report", () => r.reports.length === 2);
    expect(r.reports[1]).toMatchObject({ event: EVENT_CODES.parkedExhausted, context_kind: "message", tenant: f.tenant });
    expect(r.logs.filter((l) => l.fields.code === EVENT_CODES.parkedExhausted).length).toBe(1);
    // The key stays parked, with no further timer; two reports in all.
    expect(await parked(f)).toBe(1);
    expect(r.clock.pending()).toBe(0);
    await sleep(500);
    expect(r.reports.length).toBe(2);
  }, 240_000);

  it("retry-counted-before-attempt: a retry's attempt is counted before the handler runs (4.2 step 1, R8-1)", async () => {
    const f = await fresh();
    const seen: number[] = [];
    const r = await run(f, async () => {
      // Read on another connection: the count is committed in its own transaction before this attempt starts.
      seen.push(await attemptsOf(f));
      throw new Error("still down");
    });
    await produce(kafka.bootstrap, f.topic, [rec(f, "A")]);
    await waitFor("the first park", async () => (await attemptsOf(f)) === 1);
    await waitFor("the first wait", () => r.clock.waits.length === 1);
    r.clock.advance(1000);
    await waitFor("the retry", () => seen.length === 2);
    // The live attempt saw 0 (counted by the delivery count, not parked yet); the retry saw itself already counted.
    expect(seen[1]).toBe(2);
    await waitFor("the retry's error", async () => (await q(`select last_error from chassis_parked where subscriber = '${f.subscriber}'`)) === "still down");
    expect(await attemptsOf(f)).toBe(2);
  }, 180_000);

  it("exhausted-reported-at-start: a key counted to five but never reported is reported when the subscriber starts", async () => {
    const f = await fresh();
    const first = await run(f, async () => {
      throw new Error("down");
    });
    await produce(kafka.bootstrap, f.topic, [rec(f, "A")]);
    await waitFor("the first park", async () => (await attemptsOf(f)) === 1);
    await first.sub.stop();
    // The fifth attempt was counted and the process then died before the failure was noted.
    await q(`update chassis_parked set attempts = ${String(MAX_ATTEMPTS)} where subscriber = '${f.subscriber}' returning attempts`);
    let calls = 0;
    const second = await run(f, async () => {
      calls += 1;
    });
    await waitFor("the exhaustion report", () => second.reports.some((x) => (x as { event?: string }).event === EVENT_CODES.parkedExhausted));
    expect(second.logs.filter((l) => l.fields.code === EVENT_CODES.parkedExhausted).length).toBe(1);
    expect(calls).toBe(0);
    expect(second.clock.pending()).toBe(0);
    expect(await parked(f)).toBe(1);
  }, 180_000);

  it("jitter stays within 20% of each wait", () => {
    for (const base of RETRY_SCHEDULE_MS) {
      expect(jittered(base, () => 0)).toBe(Math.round(base * 0.8));
      expect(jittered(base, () => 0.5)).toBe(base);
      expect(jittered(base, () => 0.999999)).toBeLessThanOrEqual(Math.round(base * 1.2));
    }
    expect(waitAfter(1)).toBe(1000);
    expect(waitAfter(4)).toBe(120_000);
  });

  it("parked gauge", async () => {
    const f = await fresh();
    let failing = true;
    const r = await run(f, async () => {
      if (failing) throw new Error("down");
    });
    expect(await readGauge(f.subscriber)).toBe(0);
    await produce(kafka.bootstrap, f.topic, [rec(f, "A"), rec(f, "A"), rec(f, "B")]);
    await waitFor("both keys parked", async () => (await parked(f)) === 3);
    // Three records on two keys: the gauge counts keys.
    expect(await readGauge(f.subscriber)).toBe(2);
    failing = false;
    await waitFor("retries scheduled", () => r.clock.waits.length === 2);
    r.clock.advance(1000);
    await waitFor("recovery", async () => (await parked(f)) === 0);
    expect(await readGauge(f.subscriber)).toBe(0);
    await r.sub.stop();
    expect(await readGauge(f.subscriber)).toBeUndefined();
  }, 180_000);

  it("unknown-type-retried-at-startup", async () => {
    n += 1;
    const svc = `retrycmd${n}`;
    const topic = `cmd.${svc}`;
    const known = `${svc}.record.v1`;
    const late = `${svc}.late.v1`;
    const tenant = randomUUID();
    const subscriber = `sample.cmd${n}`;
    for (const t of [known, late]) {
      mkdirSync(join(schemasDir, t), { recursive: true });
      writeFileSync(join(schemasDir, t, "1.json"), JSON.stringify(SCHEMA));
    }
    await kafka.createTopic(topic, 1);
    const platformIndex: PlatformIndex = { tenants: [tenant], senders: { [svc]: ["sample"] }, ownedTypes: {} };
    const f = { topic, type: known, subscriber, tenant };
    const first = await run(f, async () => undefined, { platformIndex });
    const command = rec({ type: late, tenant }, "K");
    await produce(kafka.bootstrap, topic, [command]);
    await waitFor("the command to be parked", async () => (await parked(f)) === 1);
    expect(first.logs.some((l) => l.fields.code === EVENT_CODES.unknownCommandParked)).toBe(true);
    await first.sub.stop();

    // The next start has a handler for the type: the parked command is handled before anything new is read.
    const ran: string[] = [];
    const second = await run(f, async () => undefined, {
      platformIndex,
      handlers: [
        { topic, type: known, handle: async () => undefined },
        { topic, type: late, handle: async (_trx, m) => void ran.push(m.envelope.id) },
      ],
    });
    expect(ran).toEqual([command.envelope.id]);
    expect(await parked(f)).toBe(0);
    expect(await count("chassis_inbox", `subscriber = '${subscriber}' and id = '${command.envelope.id}'`)).toBe(1);
    // It was handled by the start-up retry, not by a timer: no wait was asked of the clock for it.
    expect(second.clock.waits).toEqual([]);
  }, 240_000);

  it("in order on retry", async () => {
    const f = await fresh();
    let failing = true;
    const handled: string[] = [];
    const r = await run(f, async (_trx, m) => {
      if (failing) throw new Error("down");
      handled.push(m.envelope.id);
    });
    const records = [rec(f, "A"), rec(f, "A"), rec(f, "A")];
    await produce(kafka.bootstrap, f.topic, records);
    await waitFor("three parked records", async () => (await parked(f)) === 3);
    await waitFor("a retry to be scheduled", () => r.clock.waits.length >= 1);
    failing = false;
    r.clock.advance(1000);
    await waitFor("all three handled", async () => (await parked(f)) === 0);
    expect(handled).toEqual(records.map((x) => x.envelope.id));
    expect(await count("chassis_inbox", `subscriber = '${f.subscriber}'`)).toBe(3);
  }, 180_000);
});
