import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Producer } from "@platformatic/kafka";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import type { PlatformIndex } from "@outer-pale/chassis-core";
import { startTestKafka, startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestKafka, TestPostgres } from "@outer-pale/chassis-testing";
import { EVENT_CODES, buildHeaders, toKafkaHeaders } from "../src/index.js";
import type { Handler } from "../src/index.js";
import { senderCheck } from "../src/consumer/checks.js";
import { subscribeWith } from "../src/consumer/subscribe.js";
import type { SubscribeTestHooks, Subscription } from "../src/consumer/subscribe.js";
import type { LoopStep } from "../src/consumer/loop.js";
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

async function waitFor(what: string, check: () => Promise<boolean> | boolean, timeoutMs = 60_000): Promise<void> {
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

/** One fresh service name, so every test has its own topics, types and group. */
function fresh(): { svc: string; tenant: string; subscriber: string } {
  n += 1;
  return { svc: `svc${n}`, tenant: randomUUID(), subscriber: `sub${n}` };
}

function writeRevs(type: string, revs: Record<number, unknown>): void {
  mkdirSync(join(schemasDir, type), { recursive: true });
  for (const [rev, schema] of Object.entries(revs)) writeFileSync(join(schemasDir, type, `${rev}.json`), JSON.stringify(schema));
}

interface Run {
  sub: Subscription;
  logs: Logged[];
  handled: string[];
}

async function run(
  subscriber: string,
  topics: string[],
  registrations: { topic: string; type: string; handle?: Handler }[],
  extra: { platformIndex?: PlatformIndex; hooks?: SubscribeTestHooks } = {},
): Promise<Run> {
  const logs: Logged[] = [];
  const handled: string[] = [];
  const handlers = registrations.map((r) => ({
    topic: r.topic,
    type: r.type,
    schemas: schemasDir,
    handle: r.handle ?? (async (_trx, m): Promise<void> => void handled.push(`${m.topic}:${m.envelope.id}`)),
  }));
  const sub = subscribeWith(
    {
      db,
      subscriber,
      topics,
      handlers,
      kafka: { brokers: [kafka.bootstrap] },
      retryDelayMs: 50,
      retries: { clock: manualClock() },
      logger: {
        warn: (message, fields = {}) => void logs.push({ level: "warn", message, fields }),
        error: (message, fields = {}) => void logs.push({ level: "error", message, fields }),
      },
      ...(extra.platformIndex === undefined ? {} : { platformIndex: extra.platformIndex }),
    },
    extra.hooks ?? {},
  );
  subs.push(sub);
  await sub.start();
  return { sub, logs, handled };
}

const codesOf = (logs: Logged[]): unknown[] => logs.map((l) => l.fields.code).filter((c) => c !== undefined);

/** Nothing of the record is left: no inbox row, no parked row, no delivery row. */
async function expectNoState(subscriber: string): Promise<void> {
  expect(await count("chassis_inbox", `subscriber = '${subscriber}'`)).toBe(0);
  expect(await count("chassis_parked", `subscriber = '${subscriber}'`)).toBe(0);
  expect(await count("chassis_delivery", `subscriber = '${subscriber}'`)).toBe(0);
}

beforeAll(async () => {
  [pg, kafka] = await Promise.all([startTestPostgres({ services: ["sample"] }), startTestKafka()]);
  emptyService = mkdtempSync(join(tmpdir(), "checks-"));
  mkdirSync(join(emptyService, "migrations"));
  schemasDir = mkdtempSync(join(tmpdir(), "checks-schemas-"));
  const settings = { host: pg.host, port: pg.port, poolMax: 4, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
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

describe("consumer checks", () => {
  it("foreign-type-dropped", async () => {
    const { svc, tenant, subscriber } = fresh();
    const topic = `ev.${svc}.example`;
    const own = `${svc}.example.created.v1`;
    writeRevs(own, { 1: SCHEMA });
    await kafka.createTopic(topic, 1);
    const r = await run(subscriber, [topic], [{ topic, type: own }]);
    const foreign = makeEnvelope({ type: "permissions.grant.created.v1", tenantid: tenant, source: svc });
    const good = makeEnvelope({ type: own, tenantid: tenant, source: svc });
    await produce(kafka.bootstrap, topic, [{ envelope: foreign }, { envelope: good }]);
    await waitFor("both offsets", async () => (await committed(subscriber, topic)) === 2);
    expect(r.handled).toEqual([`${topic}:${good.id}`]);
    expect(codesOf(r.logs)).toEqual([EVENT_CODES.typeMismatch]);
    expect(await count("chassis_inbox", `subscriber = '${subscriber}'`)).toBe(1);
    expect(await count("chassis_parked", `subscriber = '${subscriber}'`)).toBe(0);
    expect(await count("chassis_delivery", `subscriber = '${subscriber}'`)).toBe(0);
  }, 180_000);

  it("forged-record-dropped", async () => {
    const { svc, tenant, subscriber } = fresh();
    const topic = `ev.${svc}.example`;
    const type = `${svc}.example.created.v1`;
    writeRevs(type, { 1: SCHEMA });
    await kafka.createTopic(topic, 1);
    const r = await run(subscriber, [topic], [{ topic, type }]);
    await produce(kafka.bootstrap, topic, [{ envelope: makeEnvelope({ type, tenantid: tenant, source: "other" }) }]);
    await waitFor("the offset", async () => (await committed(subscriber, topic)) === 1);
    expect(r.handled).toEqual([]);
    expect(codesOf(r.logs)).toEqual([EVENT_CODES.senderMismatch]);
    await expectNoState(subscriber);
  }, 180_000);

  it("audit sender", async () => {
    const { svc, tenant, subscriber } = fresh();
    const topic = `audit.${svc}`;
    const type = `${svc}.audit.refused.v1`;
    writeRevs(type, { 1: SCHEMA });
    await kafka.createTopic(topic, 1);
    const r = await run(subscriber, [topic], [{ topic, type }]);
    const good = makeEnvelope({ type, tenantid: tenant, source: svc });
    await produce(kafka.bootstrap, topic, [{ envelope: makeEnvelope({ type, tenantid: tenant, source: "other" }) }, { envelope: good }]);
    await waitFor("both offsets", async () => (await committed(subscriber, topic)) === 2);
    expect(r.handled).toEqual([`${topic}:${good.id}`]);
    expect(codesOf(r.logs)).toEqual([EVENT_CODES.senderMismatch]);
  }, 180_000);

  it("undeclared-command-sender-dropped", async () => {
    const { svc, tenant, subscriber } = fresh();
    const topic = `cmd.${svc}`;
    const type = `${svc}.record.v1`;
    writeRevs(type, { 1: SCHEMA });
    await kafka.createTopic(topic, 1);
    const platformIndex: PlatformIndex = { tenants: [tenant], senders: { [svc]: ["sample"] }, ownedTypes: {} };
    const r = await run(subscriber, [topic], [{ topic, type }], { platformIndex });
    const good = makeEnvelope({ type, tenantid: tenant, source: "sample" });
    await produce(kafka.bootstrap, topic, [{ envelope: makeEnvelope({ type, tenantid: tenant, source: "other" }) }, { envelope: good }]);
    await waitFor("both offsets", async () => (await committed(subscriber, topic)) === 2);
    expect(r.handled).toEqual([`${topic}:${good.id}`]);
    expect(codesOf(r.logs)).toEqual([EVENT_CODES.undeclaredCommandSender]);
  }, 180_000);

  it("command-target-mismatch-dropped", async () => {
    const { svc, tenant, subscriber } = fresh();
    const topic = `cmd.${svc}`;
    const type = `${svc}.record.v1`;
    writeRevs(type, { 1: SCHEMA });
    await kafka.createTopic(topic, 1);
    const platformIndex: PlatformIndex = { tenants: [tenant], senders: { [svc]: ["sample"] }, ownedTypes: {} };
    const r = await run(subscriber, [topic], [{ topic, type }], { platformIndex });
    await produce(kafka.bootstrap, topic, [{ envelope: makeEnvelope({ type: "other-svc.record.v1", tenantid: tenant, source: "sample" }) }]);
    await waitFor("the offset", async () => (await committed(subscriber, topic)) === 1);
    expect(r.handled).toEqual([]);
    expect(codesOf(r.logs)).toEqual([EVENT_CODES.commandTargetMismatch]);
    await expectNoState(subscriber);
  }, 180_000);

  it("unknown command is parked", async () => {
    const { svc, tenant, subscriber } = fresh();
    const topic = `cmd.${svc}`;
    const known = `${svc}.record.v1`;
    writeRevs(known, { 1: SCHEMA });
    await kafka.createTopic(topic, 1);
    const platformIndex: PlatformIndex = { tenants: [tenant], senders: { [svc]: ["sample"] }, ownedTypes: {} };
    const r = await run(subscriber, [topic], [{ topic, type: known }], { platformIndex });
    await produce(kafka.bootstrap, topic, [{ envelope: makeEnvelope({ type: `${svc}.other.v1`, tenantid: tenant, source: "sample" }) }]);
    await waitFor("the offset", async () => (await committed(subscriber, topic)) === 1);
    expect(r.handled).toEqual([]);
    expect(await count("chassis_inbox", `subscriber = '${subscriber}'`)).toBe(0);
    expect(await count("chassis_parked", `subscriber = '${subscriber}'`)).toBe(1);
  }, 180_000);

  it("handler-chosen-by-topic-and-type", async () => {
    const { svc, tenant, subscriber } = fresh();
    const topicA = `ev.${svc}.agga`;
    const topicB = `ev.${svc}.aggb`;
    const typeA = `${svc}.agga.created.v1`;
    const typeB = `${svc}.aggb.created.v1`;
    writeRevs(typeA, { 1: SCHEMA });
    writeRevs(typeB, { 1: SCHEMA });
    await Promise.all([kafka.createTopic(topicA, 1), kafka.createTopic(topicB, 1)]);
    const seenA: string[] = [];
    const seenB: string[] = [];
    const r = await run(
      subscriber,
      [topicA, topicB],
      [
        { topic: topicA, type: typeA, handle: async (_t, m) => void seenA.push(m.envelope.id) },
        { topic: topicB, type: typeB, handle: async (_t, m) => void seenB.push(m.envelope.id) },
      ],
    );
    const a = makeEnvelope({ type: typeA, tenantid: tenant, source: svc });
    const b = makeEnvelope({ type: typeB, tenantid: tenant, source: svc });
    const crossed = makeEnvelope({ type: typeA, tenantid: tenant, source: svc });
    await produce(kafka.bootstrap, topicA, [{ envelope: a }]);
    await produce(kafka.bootstrap, topicB, [{ envelope: crossed }, { envelope: b }]);
    await waitFor("the offsets", async () => (await committed(subscriber, topicA)) + (await committed(subscriber, topicB)) === 3);
    expect(seenA).toEqual([a.id]);
    expect(seenB).toEqual([b.id]);
    expect(codesOf(r.logs)).toEqual([EVENT_CODES.typeMismatch]);
  }, 180_000);

  it("unknown-event-skipped", async () => {
    const { svc, tenant, subscriber } = fresh();
    const topic = `ev.${svc}.example`;
    const type = `${svc}.example.created.v1`;
    writeRevs(type, { 1: SCHEMA });
    await kafka.createTopic(topic, 1);
    const r = await run(subscriber, [topic], [{ topic, type }]);
    const good = makeEnvelope({ type, tenantid: tenant, source: svc });
    await produce(kafka.bootstrap, topic, [
      { envelope: makeEnvelope({ type: `${svc}.example.deleted.v1`, tenantid: tenant, source: svc }) },
      { envelope: makeEnvelope({ type: `${svc}.example.created.v2`, tenantid: tenant, source: svc }) },
      { envelope: good },
    ]);
    await waitFor("all offsets", async () => (await committed(subscriber, topic)) === 3);
    expect(r.handled).toEqual([`${topic}:${good.id}`]);
    expect(codesOf(r.logs)).toEqual([EVENT_CODES.unknownTypeSkipped, EVENT_CODES.unknownTypeSkipped]);
    expect(await count("chassis_inbox", `subscriber = '${subscriber}'`)).toBe(1);
    expect(await count("chassis_parked", `subscriber = '${subscriber}'`)).toBe(0);
    expect(await count("chassis_delivery", `subscriber = '${subscriber}'`)).toBe(0);
  }, 180_000);

  it("unknown-field-ignored", async () => {
    const { svc, tenant, subscriber } = fresh();
    const topic = `ev.${svc}.example`;
    const type = `${svc}.example.created.v1`;
    writeRevs(type, { 1: SCHEMA });
    await kafka.createTopic(topic, 1);
    const r = await run(subscriber, [topic], [{ topic, type }]);
    const envelope = makeEnvelope({ type, tenantid: tenant, source: svc });
    await produce(kafka.bootstrap, topic, [{ envelope, data: { name: "n", extra: { added: "later" } } }]);
    await waitFor("the offset", async () => (await committed(subscriber, topic)) === 1);
    expect(r.handled).toEqual([`${topic}:${envelope.id}`]);
  }, 180_000);

  it("schema-on-receipt", async () => {
    const { svc, tenant, subscriber } = fresh();
    const topic = `ev.${svc}.example`;
    const type = `${svc}.example.created.v1`;
    writeRevs(type, { 1: SCHEMA });
    await kafka.createTopic(topic, 1);
    const r = await run(subscriber, [topic], [{ topic, type }]);
    await produce(kafka.bootstrap, topic, [{ envelope: makeEnvelope({ type, tenantid: tenant, source: svc }), data: { name: 5 } }]);
    await waitFor("the offset", async () => (await committed(subscriber, topic)) === 1);
    expect(r.handled).toEqual([]);
    expect(await count("chassis_inbox", `subscriber = '${subscriber}'`)).toBe(0);
    expect(await count("chassis_parked", `subscriber = '${subscriber}'`)).toBe(1);
  }, 180_000);

  it("highest revision of the major", async () => {
    const { svc, tenant, subscriber } = fresh();
    const topic = `ev.${svc}.example`;
    const type = `${svc}.example.created.v1`;
    const rev = (field: string): unknown => ({ $schema: SCHEMA.$schema, type: "object", required: [field], properties: { [field]: { type: "integer" } } });
    writeRevs(type, { 1: rev("a"), 2: rev("b") });
    await kafka.createTopic(topic, 1);
    const r = await run(subscriber, [topic], [{ topic, type }]);
    const envelope = makeEnvelope({ type, tenantid: tenant, source: svc });
    await produce(kafka.bootstrap, topic, [{ envelope, data: { b: 1 } }]);
    await waitFor("the offset", async () => (await committed(subscriber, topic)) === 1);
    expect(r.handled).toEqual([`${topic}:${envelope.id}`]);
  }, 180_000);

  it("invalid-envelope-dropped", async () => {
    const { svc, tenant, subscriber } = fresh();
    const topic = `ev.${svc}.example`;
    const type = `${svc}.example.created.v1`;
    writeRevs(type, { 1: SCHEMA });
    await kafka.createTopic(topic, 1);
    const r = await run(subscriber, [topic], [{ topic, type }]);
    const headers = buildHeaders(makeEnvelope({ type, tenantid: tenant, source: svc }));
    delete headers.ce_id;
    const producer = new Producer({ clientId: "checks-test", bootstrapBrokers: [kafka.bootstrap] });
    try {
      await producer.send({ messages: [{ topic, key: Buffer.from("k"), value: Buffer.from(JSON.stringify({ name: "n" })), headers: toKafkaHeaders(headers) }] });
    } finally {
      await producer.close();
    }
    await waitFor("the offset", async () => (await committed(subscriber, topic)) === 1);
    expect(r.handled).toEqual([]);
    expect(codesOf(r.logs)).toEqual([EVENT_CODES.invalidEnvelope]);
    await expectNoState(subscriber);
  }, 180_000);

  it("drop-log-has-no-payload", async () => {
    const { svc, tenant, subscriber } = fresh();
    const topic = `ev.${svc}.example`;
    const type = `${svc}.example.created.v1`;
    writeRevs(type, { 1: SCHEMA });
    await kafka.createTopic(topic, 1);
    const r = await run(subscriber, [topic], [{ topic, type }]);
    await produce(kafka.bootstrap, topic, [{ envelope: makeEnvelope({ type, tenantid: tenant, source: "other" }), data: { name: "TOPSECRET-FORGED" } }]);
    await waitFor("the offset", async () => (await committed(subscriber, topic)) === 1);
    expect(r.logs.length).toBe(1);
    expect(JSON.stringify(r.logs)).not.toContain("TOPSECRET");
    expect(Object.keys(r.logs[0]!.fields).sort()).toEqual(["ce_id", "ce_source", "ce_type", "code", "offset", "partition", "subscriber", "topic"]);
  }, 180_000);

  it("consumer-step-order", async () => {
    const { svc, tenant, subscriber } = fresh();
    const topic = `ev.${svc}.example`;
    const type = `${svc}.example.created.v1`;
    writeRevs(type, { 1: SCHEMA });
    await kafka.createTopic(topic, 1);
    const steps: LoopStep[] = [];
    await run(subscriber, [topic], [{ topic, type }], { hooks: { onStep: (s) => void steps.push(s) } });
    await produce(kafka.bootstrap, topic, [{ envelope: makeEnvelope({ type, tenantid: tenant, source: svc }) }]);
    await waitFor("the offset", async () => (await committed(subscriber, topic)) === 1);
    expect(steps).toEqual(["delivery-count", "sender", "unknown-type", "schema", "inbox-read", "handler"]);
  }, 180_000);

  it("refuses a subscription that could never work", () => {
    const base = { db, subscriber: "x", kafka: { brokers: ["localhost:1"] } };
    const handle: Handler = async () => undefined;
    writeRevs("x.example.created.v1", { 1: SCHEMA });
    const reg = { topic: "ev.x.example", type: "x.example.created.v1", handle, schemas: schemasDir };
    expect(() => subscribeWith({ ...base, topics: ["cmd.x"], handlers: [] }, {})).toThrow(/platform index/);
    expect(() => subscribeWith({ ...base, topics: ["nonsense"], handlers: [] }, {})).toThrow(/not ev/);
    expect(() => subscribeWith({ ...base, topics: ["ev.x.other"], handlers: [reg] }, {})).toThrow(/not subscribed/);
    expect(() => subscribeWith({ ...base, topics: ["ev.x.example"], handlers: [reg, reg] }, {})).toThrow(/two handlers/);
    expect(() => subscribeWith({ ...base, topics: ["ev.x.example"], handlers: [{ ...reg, type: "x.example.gone.v1" }] }, {})).toThrow(/no schema revision/);
  });

  it("senderCheck decides without a broker", () => {
    const e = (type: string, source: string) => makeEnvelope({ type, source, tenantid: "t" });
    const index: PlatformIndex = { tenants: [], senders: { sink: ["sample"] }, ownedTypes: {} };
    expect(senderCheck("ev.a.b", e("a.b.created.v1", "a"))).toEqual({ ok: true });
    expect(senderCheck("ev.a.b", e("a.c.created.v1", "a"))).toEqual({ ok: false, code: EVENT_CODES.typeMismatch });
    expect(senderCheck("ev.a.b", e("a.audit.x.v1", "a"))).toEqual({ ok: false, code: EVENT_CODES.typeMismatch });
    expect(senderCheck("ev.a.b", e("a.b.created.v1", "z"))).toEqual({ ok: false, code: EVENT_CODES.senderMismatch });
    expect(senderCheck("audit.a", e("a.audit.x.v1", "a"))).toEqual({ ok: true });
    expect(senderCheck("audit.a", e("a.b.created.v1", "a"))).toEqual({ ok: false, code: EVENT_CODES.typeMismatch });
    // M37 (S03): an audit type naming another service is refused on this service's audit topic.
    expect(senderCheck("audit.a", e("b.audit.x.v1", "a"))).toEqual({ ok: false, code: EVENT_CODES.typeMismatch });
    expect(senderCheck("cmd.sink", e("sink.rec.v1", "sample"), index)).toEqual({ ok: true });
    expect(senderCheck("cmd.sink", e("sink.rec.v1", "zed"), index)).toEqual({ ok: false, code: EVENT_CODES.undeclaredCommandSender });
    expect(senderCheck("cmd.sink", e("sink.rec.v1", "zed"))).toEqual({ ok: false, code: EVENT_CODES.undeclaredCommandSender });
    expect(senderCheck("cmd.sink", e("other.rec.v1", "sample"), index)).toEqual({ ok: false, code: EVENT_CODES.commandTargetMismatch });
  });

  it("every event code is documented", () => {
    const doc = readFileSync(join(import.meta.dirname, "..", "etc", "event-codes.md"), "utf8");
    for (const code of Object.values(EVENT_CODES)) expect(doc).toContain(code);
  });
});
