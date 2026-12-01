import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventEmitter } from "node:events";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import type { ChassisLogger, PlatformIndex } from "@outer-pale/chassis-core";
import { startTestKafka, startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestKafka, TestPostgres } from "@outer-pale/chassis-testing";
import { EVENT_CODES } from "../src/index.js";
import type { Handler } from "../src/index.js";
import { subscribeWith } from "../src/consumer/subscribe.js";
import type { SubscribeTestHooks, Subscription } from "../src/consumer/subscribe.js";
import { manualClock } from "./helpers/clock.js";
import { makeEnvelope, produce } from "./helpers/produce.js";

const SCHEMA = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", required: ["name"], properties: { name: { type: "string" } } };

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

async function committed(group: string, topic: string): Promise<number> {
  let out: string;
  try {
    out = await kafka.exec(["/opt/kafka/bin/kafka-consumer-groups.sh", "--bootstrap-server", "localhost:9094", "--describe", "--group", group]);
  } catch {
    return 0;
  }
  let total = 0;
  for (const line of out.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols[1] === topic) total += Number(cols[3]) || 0;
  }
  return total;
}

interface Logged {
  level: "warn" | "error";
  message: string;
  fields: Record<string, unknown>;
}

interface Run {
  sub: Subscription;
  logs: Logged[];
  /** Exception reports written through the chassis-core reporter. */
  reports: Record<string, unknown>[];
  /** `key` of every record the handler ran for. */
  ran: string[];
}

/** A fresh aggregate, topic, type, tenant and subscriber, so every test shares nothing but the servers. */
async function fresh(): Promise<{ topic: string; type: string; subscriber: string; tenant: string }> {
  n += 1;
  const topic = `ev.sample.p${n}`;
  const type = `sample.p${n}.created.v1`;
  mkdirSync(join(schemasDir, type), { recursive: true });
  writeFileSync(join(schemasDir, type, "1.json"), JSON.stringify(SCHEMA));
  await kafka.createTopic(topic, 1);
  return { topic, type, subscriber: `sample.p${n}`, tenant: randomUUID() };
}

/** Starts a consumer whose handler fails for records of key `A` and succeeds for every other key. */
async function run(f: { topic: string; type: string; subscriber: string }, handle?: Handler, hooks: SubscribeTestHooks = {}): Promise<Run> {
  const logs: Logged[] = [];
  const reports: Record<string, unknown>[] = [];
  const ran: string[] = [];
  const reportLogger = { error: (fields: Record<string, unknown>) => void reports.push(fields) } as unknown as ChassisLogger;
  const sub = subscribeWith(
    {
      db,
      subscriber: f.subscriber,
      topics: [f.topic],
      handlers: [
        {
          topic: f.topic,
          type: f.type,
          schemas: schemasDir,
          handle:
            handle ??
            (async (_trx, m): Promise<void> => {
              ran.push(m.key ?? "");
              if (m.key === "A") throw new Error("poison");
            }),
        },
      ],
      kafka: { brokers: [kafka.bootstrap] },
      retryDelayMs: 50,
      retries: { clock: manualClock() },
      reportLogger,
      logger: {
        warn: (message, fields = {}) => void logs.push({ level: "warn", message, fields }),
        error: (message, fields = {}) => void logs.push({ level: "error", message, fields }),
      },
    },
    hooks,
  );
  subs.push(sub);
  await sub.start();
  return { sub, logs, reports, ran };
}

const rec = (f: { type: string; tenant: string }, key: string, data: unknown = { name: "n" }): { envelope: ReturnType<typeof makeEnvelope>; data: unknown } => ({
  envelope: makeEnvelope({ type: f.type, tenantid: f.tenant, source: "sample", subject: key }),
  data,
});

const codes = (r: Run): unknown[] => r.logs.map((l) => l.fields.code);

beforeAll(async () => {
  [pg, kafka] = await Promise.all([startTestPostgres({ services: ["sample"] }), startTestKafka()]);
  emptyService = mkdtempSync(join(tmpdir(), "parking-"));
  schemasDir = mkdtempSync(join(tmpdir(), "parking-schemas-"));
  mkdirSync(join(emptyService, "migrations"));
  const settings = { host: pg.host, port: pg.port, poolMax: 4, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir: emptyService });
  db = createDb({ service: "sample", settings, password: pg.password });
}, 300_000);

afterAll(async () => {
  await q("grant insert on chassis_parked to sample_app").catch(() => undefined);
  await Promise.all(subs.map((s) => s.stop()));
  await db?.destroy();
  await Promise.all([pg?.stop(), kafka?.stop()]);
  if (emptyService) rmSync(emptyService, { recursive: true, force: true });
  if (schemasDir) rmSync(schemasDir, { recursive: true, force: true });
}, 120_000);

describe("parking", () => {
  it("poison key parks alone", async () => {
    const f = await fresh();
    const r = await run(f);
    const a = rec(f, "A");
    const b = rec(f, "B");
    await produce(kafka.bootstrap, f.topic, [a, b]);
    await waitFor("the offset to pass both records", async () => (await committed(f.subscriber, f.topic)) === 2);
    expect(r.ran).toEqual(["A", "B"]);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}' and partition_key = 'A'`)).toBe(1);
    expect(await count("chassis_inbox", `subscriber = '${f.subscriber}' and id = '${b.envelope.id}'`)).toBe(1);
    expect(await count("chassis_inbox", `subscriber = '${f.subscriber}' and id = '${a.envelope.id}'`)).toBe(0);
    expect(await count("chassis_delivery", `subscriber = '${f.subscriber}'`)).toBe(0);
  }, 180_000);

  it("appended behind with no inbox row", async () => {
    const f = await fresh();
    const r = await run(f);
    const records = [rec(f, "A"), rec(f, "B"), rec(f, "A"), rec(f, "B"), rec(f, "A")];
    await produce(kafka.bootstrap, f.topic, records);
    await waitFor("the offset to pass five records", async () => (await committed(f.subscriber, f.topic)) === 5);
    // The handler ran for A once (the first record) and for both B records; A2 and A3 never reached it.
    expect(r.ran).toEqual(["A", "B", "B"]);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}' and partition_key = 'A'`)).toBe(3);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}' and kafka_offset in (0, 2, 4)`)).toBe(3);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}' and last_error like 'behind%'`)).toBe(2);
    expect(await count("chassis_inbox", `subscriber = '${f.subscriber}'`)).toBe(2);
    for (const a of [records[0]!, records[2]!, records[4]!]) expect(await count("chassis_inbox", `subscriber = '${f.subscriber}' and id = '${a.envelope.id}'`)).toBe(0);
    // One exception report, at the first park; the two appended records are not new failures.
    expect(r.reports.length).toBe(1);
    expect(r.reports[0]).toMatchObject({ event: EVENT_CODES.parked, context_kind: "message", tenant: f.tenant });
    expect(codes(r).filter((c) => c === EVENT_CODES.parked).length).toBe(3);
  }, 180_000);

  it("third delivery parks without the handler", async () => {
    const f = await fresh();
    // Two earlier deliveries of the record at offset 0 left no outcome (a process that died in its handler).
    await q(`insert into chassis_delivery values ('${f.subscriber}', '${f.topic}', 0, 0, 2)`);
    const ran: string[] = [];
    const r = await run(f, async (_trx, m) => void ran.push(m.key ?? ""));
    await produce(kafka.bootstrap, f.topic, [rec(f, "C")]);
    await waitFor("the offset", async () => (await committed(f.subscriber, f.topic)) === 1);
    expect(ran).toEqual([]);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}' and attempts = 3`)).toBe(1);
    expect(await count("chassis_inbox", `subscriber = '${f.subscriber}'`)).toBe(0);
    expect(await count("chassis_delivery", `subscriber = '${f.subscriber}'`)).toBe(0);
    expect(r.reports.length).toBe(1);
  }, 180_000);

  it("third delivery with an inbox row is skipped, not parked", async () => {
    const f = await fresh();
    const record = rec(f, "C");
    await q(`insert into chassis_delivery values ('${f.subscriber}', '${f.topic}', 0, 0, 2)`);
    await q(`insert into chassis_inbox (subscriber, source, id) values ('${f.subscriber}', 'sample', '${record.envelope.id}')`);
    const ran: string[] = [];
    const r = await run(f, async (_trx, m) => void ran.push(m.key ?? ""));
    await produce(kafka.bootstrap, f.topic, [record]);
    await waitFor("the offset", async () => (await committed(f.subscriber, f.topic)) === 1);
    expect(ran).toEqual([]);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}'`)).toBe(0);
    expect(await count("chassis_delivery", `subscriber = '${f.subscriber}'`)).toBe(0);
    expect(r.reports.length).toBe(0);
  }, 180_000);

  it("missing-field-parked-on-receipt", async () => {
    const f = await fresh();
    const r = await run(f);
    await produce(kafka.bootstrap, f.topic, [rec(f, "D", {}), rec(f, "B")]);
    await waitFor("the offset to pass both", async () => (await committed(f.subscriber, f.topic)) === 2);
    expect(r.ran).toEqual(["B"]);
    expect(codes(r)).toEqual([EVENT_CODES.schemaInvalidParked]);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}' and partition_key = 'D'`)).toBe(1);
    expect(await count("chassis_inbox", `subscriber = '${f.subscriber}'`)).toBe(1);
    expect(r.reports.length).toBe(1);
    expect(r.reports[0]).toMatchObject({ event: EVENT_CODES.schemaInvalidParked });
    // Ids and codes only: the log line carries no payload.
    expect(JSON.stringify(r.logs)).not.toContain("\"name\"");
  }, 180_000);

  it("unknown-command-parked", async () => {
    n += 1;
    const svc = `cmdsvc${n}`;
    const topic = `cmd.${svc}`;
    const known = `${svc}.record.v1`;
    const tenant = randomUUID();
    const subscriber = `sample.cmd${n}`;
    mkdirSync(join(schemasDir, known), { recursive: true });
    writeFileSync(join(schemasDir, known, "1.json"), JSON.stringify(SCHEMA));
    await kafka.createTopic(topic, 1);
    const platformIndex: PlatformIndex = { tenants: [tenant], senders: { [svc]: ["sample"] }, ownedTypes: {} };
    const reports: Record<string, unknown>[] = [];
    const logs: Logged[] = [];
    const sub = subscribeWith(
      {
        db,
        subscriber,
        topics: [topic],
        handlers: [{ topic, type: known, schemas: schemasDir, handle: async () => undefined }],
        platformIndex,
        kafka: { brokers: [kafka.bootstrap] },
        retryDelayMs: 50,
        retries: { clock: manualClock() },
        reportLogger: { error: (fields: Record<string, unknown>) => void reports.push(fields) } as unknown as ChassisLogger,
        logger: { warn: (message, fields = {}) => void logs.push({ level: "warn", message, fields }), error: (message, fields = {}) => void logs.push({ level: "error", message, fields }) },
      },
      {},
    );
    subs.push(sub);
    await sub.start();
    await produce(kafka.bootstrap, topic, [{ envelope: makeEnvelope({ type: `${svc}.other.v1`, tenantid: tenant, source: "sample" }) }]);
    await waitFor("the offset", async () => (await committed(subscriber, topic)) === 1);
    expect(logs.map((l) => l.fields.code)).toEqual([EVENT_CODES.unknownCommandParked]);
    expect(reports.length).toBe(1);
    expect(await count("chassis_parked", `subscriber = '${subscriber}'`)).toBe(1);
    expect(await count("chassis_inbox", `subscriber = '${subscriber}'`)).toBe(0);
  }, 180_000);

  it("no offset past an unresolved record", async () => {
    const f = await fresh();
    await q("revoke insert on chassis_parked from sample_app");
    const sampled: number[] = [];
    let r: Run;
    try {
      r = await run(f);
      await produce(kafka.bootstrap, f.topic, [rec(f, "A"), rec(f, "B")]);
      await waitFor("a parking failure", () => r.logs.some((l) => l.fields.code === EVENT_CODES.parkingFailed));
      // Each describe call is one second or more of wall time: the hold outlasts several retries.
      for (let i = 0; i < 4; i += 1) sampled.push(await committed(f.subscriber, f.topic));
      expect(sampled).toEqual([0, 0, 0, 0]);
      expect(r.ran).toEqual(["A"]);
      expect(await count("chassis_inbox", `subscriber = '${f.subscriber}'`)).toBe(0);
    } finally {
      await q("grant insert on chassis_parked to sample_app");
    }
    await waitFor("the offset to pass both", async () => (await committed(f.subscriber, f.topic)) === 2);
    expect(r.ran).toEqual(["A", "B"]);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}' and partition_key = 'A'`)).toBe(1);
    expect(r.logs.filter((l) => l.fields.code === EVENT_CODES.parkingFailed).length).toBeGreaterThan(1);
    expect(r.reports.length).toBe(1);
  }, 180_000);

  it("parking-failure-pauses-partition", async () => {
    const f = await fresh();
    await q("revoke insert on chassis_parked from sample_app");
    const session = 6_000;
    let consumer: EventEmitter & { memberId?: string | null } = undefined as never;
    const seen = { heartbeats: 0, rebalances: 0, lost: 0, joins: 0 };
    let r: Run;
    try {
      r = await run(f, undefined, {
        sessionTimeoutMs: session,
        heartbeatIntervalMs: 1_000,
        onConsumer: (c) => {
          consumer = c as unknown as typeof consumer;
          c.on("consumer:heartbeat:end", () => void (seen.heartbeats += 1));
          c.on("consumer:group:rebalance", () => void (seen.rebalances += 1));
          c.on("consumer:group:lost", () => void (seen.lost += 1));
          c.on("consumer:group:join", () => void (seen.joins += 1));
        },
      });
      await produce(kafka.bootstrap, f.topic, [rec(f, "A"), rec(f, "B")]);
      await waitFor("a parking failure", () => r.logs.some((l) => l.fields.code === EVENT_CODES.parkingFailed));
      const before = { ...seen };
      const member = consumer.memberId;
      const heldAt = Date.now();
      // Hold the record for much longer than the session timeout: a consumer that stopped heartbeating would be removed
      // from the group by then (RESEARCH A2).
      await sleep(session * 2.5);
      expect(Date.now() - heldAt).toBeGreaterThan(session);
      expect(seen.heartbeats - before.heartbeats).toBeGreaterThanOrEqual(6);
      expect(seen.rebalances).toBe(before.rebalances);
      expect(seen.lost).toBe(before.lost);
      expect(seen.joins).toBe(before.joins);
      expect(consumer.memberId).toBe(member);
      expect(r.ran).toEqual(["A"]);
    } finally {
      await q("grant insert on chassis_parked to sample_app");
    }
    // The same member commits after the hold: a session that had expired would refuse the offset commit.
    await waitFor("the offset to pass both", async () => (await committed(f.subscriber, f.topic)) === 2);
    expect(r.ran).toEqual(["A", "B"]);
    expect(seen.lost).toBe(0);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}'`)).toBe(1);
  }, 240_000);
});
