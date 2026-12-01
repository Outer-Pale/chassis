import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, migrate } from "@outer-pale/chassis-db";
import type { Db, TxExtension } from "@outer-pale/chassis-db";
import { startTestKafka, startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestKafka, TestPostgres } from "@outer-pale/chassis-testing";
import { events } from "../src/index.js";
import type { OutsideHandler } from "../src/index.js";
import { NO_COMMIT_ERROR } from "../src/consumer/outside-tx.js";
import { subscribeWith } from "../src/consumer/subscribe.js";
import type { Subscription } from "../src/consumer/subscribe.js";
import { manualClock } from "./helpers/clock.js";
import { makeEnvelope, produce } from "./helpers/produce.js";

const SCHEMA = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", required: ["name"], properties: { name: { type: "string" } } };
const AUDIT_SCHEMA = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", required: ["note"], properties: { note: { type: "string" } } };
const AUDIT_TYPE = "sample.audit.outside.v1";

const ev = events({
  service: "sample",
  schemaBase: "https://schemas.example.test/sample",
  aggregates: ["example"],
  types: [],
  audits: [{ type: AUDIT_TYPE, major: 1, rev: 1, schema: AUDIT_SCHEMA }],
});

/** Fails the next transaction at its commit check, after everything in it has been written. */
const tripwire = { armed: false };
const tripwireExtension: TxExtension = {
  name: "tripwire",
  attach: () => ({}),
  async beforeCommit() {
    if (tripwire.armed) {
      tripwire.armed = false;
      throw new Error("tripwire: forced failure after the audit insert");
    }
  },
};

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

/** A fresh topic, type, tenant and subscriber, so every test shares nothing but the servers. */
async function fresh(): Promise<{ topic: string; type: string; subscriber: string; tenant: string }> {
  n += 1;
  const topic = `ev.sample.o${n}`;
  const type = `sample.o${n}.created.v1`;
  mkdirSync(join(schemasDir, type), { recursive: true });
  writeFileSync(join(schemasDir, type, "1.json"), JSON.stringify(SCHEMA));
  await kafka.createTopic(topic, 1);
  return { topic, type, subscriber: `sample.o${n}`, tenant: randomUUID() };
}

async function start(f: { topic: string; type: string; subscriber: string }, handle: OutsideHandler): Promise<Subscription> {
  const sub = subscribeWith(
    {
      db,
      subscriber: f.subscriber,
      topics: [f.topic],
      handlers: [{ mode: "outsideTransaction", topic: f.topic, type: f.type, schemas: schemasDir, handle }],
      kafka: { brokers: [kafka.bootstrap] },
      retryDelayMs: 50,
      retries: { clock: manualClock() },
    },
    {},
  );
  subs.push(sub);
  await sub.start();
  return sub;
}

const rec = (f: { type: string; tenant: string }, key: string, source = "sample"): { envelope: ReturnType<typeof makeEnvelope>; data: unknown } => ({
  envelope: makeEnvelope({ type: f.type, tenantid: f.tenant, source, subject: key }),
  data: { name: "n" },
});

/** Tries the key's session lock from another connection; unlocks again at once when it gets it. */
async function lockIsFree(subscriber: string, key: string): Promise<boolean> {
  const client = await db.pool.connect();
  try {
    const r = await client.query<{ ok: boolean }>("select pg_try_advisory_lock(hashtext($1::text || ':' || $2::text)) as ok", [subscriber, key]);
    if (r.rows[0]?.ok === true) await client.query("select pg_advisory_unlock(hashtext($1::text || ':' || $2::text))", [subscriber, key]);
    return r.rows[0]?.ok === true;
  } finally {
    client.release();
  }
}

beforeAll(async () => {
  [pg, kafka] = await Promise.all([startTestPostgres({ services: ["sample"] }), startTestKafka()]);
  emptyService = mkdtempSync(join(tmpdir(), "outside-"));
  schemasDir = mkdtempSync(join(tmpdir(), "outside-schemas-"));
  mkdirSync(join(emptyService, "migrations"));
  const settings = { host: pg.host, port: pg.port, poolMax: 6, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir: emptyService });
  db = createDb({ service: "sample", settings, password: pg.password, extensions: [ev.extension, tripwireExtension] });
}, 300_000);

afterAll(async () => {
  await Promise.all(subs.map((s) => s.stop()));
  await db?.destroy();
  await Promise.all([pg?.stop(), kafka?.stop()]);
  if (emptyService) rmSync(emptyService, { recursive: true, force: true });
  if (schemasDir) rmSync(schemasDir, { recursive: true, force: true });
}, 120_000);

describe("outsideTransaction mode", () => {
  it("outside-transaction-commit", async () => {
    const f = await fresh();
    const ran: string[] = [];
    await start(f, async ({ message, commit, connection }) => {
      ran.push(message.key ?? "");
      await commit(connection);
    });
    const a = rec(f, "A");
    await produce(kafka.bootstrap, f.topic, [a]);
    await waitFor("the offset", async () => (await committed(f.subscriber, f.topic)) === 1);
    expect(ran).toEqual(["A"]);
    expect(await count("chassis_inbox", `subscriber = '${f.subscriber}' and id = '${a.envelope.id}'`)).toBe(1);
    expect(await count("chassis_delivery", `subscriber = '${f.subscriber}'`)).toBe(0);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}'`)).toBe(0);
  }, 180_000);

  it("commit-with-audit", async () => {
    const f = await fresh();
    await start(f, async ({ commit }) => {
      await commit(undefined, { audit: { action: "outside", payload: { note: "refused" } } });
    });
    const a = rec(f, "A");
    await produce(kafka.bootstrap, f.topic, [a]);
    await waitFor("the offset", async () => (await committed(f.subscriber, f.topic)) === 1);
    expect(await count("chassis_inbox", `subscriber = '${f.subscriber}' and id = '${a.envelope.id}'`)).toBe(1);
    expect(await count("chassis_delivery", `subscriber = '${f.subscriber}'`)).toBe(0);
    // The audit row names the incoming message as its cause and the incoming actor as its subject.
    expect(await count("chassis_outbox", `kind = 'audit' and type = '${AUDIT_TYPE}' and ce_causationid = '${a.envelope.id}' and ce_authid = 'u-1' and ce_tenantid = '${f.tenant}'`)).toBe(1);
  }, 180_000);

  it("audit-failure-leaves-neither", async () => {
    const f = await fresh();
    const before = await count("chassis_outbox", `type = '${AUDIT_TYPE}'`);
    await start(f, async ({ commit }) => {
      tripwire.armed = true;
      await commit(undefined, { audit: { action: "outside", payload: { note: "x" } } });
    });
    const a = rec(f, "A");
    await produce(kafka.bootstrap, f.topic, [a]);
    await waitFor("the offset", async () => (await committed(f.subscriber, f.topic)) === 1);
    // The failure came after the audit insert and the inbox insert: neither stayed, and the record is parked.
    expect(await count("chassis_outbox", `type = '${AUDIT_TYPE}'`)).toBe(before);
    expect(await count("chassis_inbox", `subscriber = '${f.subscriber}'`)).toBe(0);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}' and last_error like 'tripwire%'`)).toBe(1);
  }, 180_000);

  it("no-commit-is-a-failure", async () => {
    const f = await fresh();
    const ran: string[] = [];
    await start(f, async ({ message }) => {
      ran.push(message.key ?? "");
    });
    const a = rec(f, "A");
    await produce(kafka.bootstrap, f.topic, [a]);
    await waitFor("the offset", async () => (await committed(f.subscriber, f.topic)) === 1);
    expect(ran).toEqual(["A"]);
    expect(await count("chassis_inbox", `subscriber = '${f.subscriber}'`)).toBe(0);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}' and last_error = '${NO_COMMIT_ERROR}'`)).toBe(1);
    expect(await count("chassis_delivery", `subscriber = '${f.subscriber}'`)).toBe(0);
    expect(await lockIsFree(f.subscriber, "A")).toBe(true);
  }, 180_000);

  it("a-throwing-handler-parks-and-frees-the-lock", async () => {
    const f = await fresh();
    await start(f, async () => {
      throw new Error("openfga is down");
    });
    await produce(kafka.bootstrap, f.topic, [rec(f, "A")]);
    await waitFor("the offset", async () => (await committed(f.subscriber, f.topic)) === 1);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}' and last_error = 'openfga is down'`)).toBe(1);
    expect(await count("chassis_inbox", `subscriber = '${f.subscriber}'`)).toBe(0);
    expect(await lockIsFree(f.subscriber, "A")).toBe(true);
  }, 180_000);

  it("checks-first: a forged record never reaches the handler", async () => {
    const f = await fresh();
    const ran: string[] = [];
    await start(f, async ({ message, commit }) => {
      ran.push(message.envelope.source);
      await commit();
    });
    await produce(kafka.bootstrap, f.topic, [rec(f, "A", "other"), rec(f, "B")]);
    await waitFor("the offset to pass both", async () => (await committed(f.subscriber, f.topic)) === 2);
    expect(ran).toEqual(["sample"]);
    expect(await count("chassis_inbox", `subscriber = '${f.subscriber}'`)).toBe(1);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}'`)).toBe(0);
  }, 180_000);

  it("session-lock: held while the handler runs, free after", async () => {
    const f = await fresh();
    const during: boolean[] = [];
    await start(f, async ({ commit, connection }) => {
      during.push(await lockIsFree(f.subscriber, "A"));
      await commit(connection);
    });
    await produce(kafka.bootstrap, f.topic, [rec(f, "A")]);
    await waitFor("the offset", async () => (await committed(f.subscriber, f.topic)) === 1);
    expect(during).toEqual([false]);
    expect(await lockIsFree(f.subscriber, "A")).toBe(true);
  }, 180_000);
});
