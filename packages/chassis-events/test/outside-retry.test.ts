import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import { startTestKafka, startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestKafka, TestPostgres } from "@outer-pale/chassis-testing";
import { events } from "../src/index.js";
import type { OutsideHandler } from "../src/index.js";
import { subscribeWith } from "../src/consumer/subscribe.js";
import type { Subscription } from "../src/consumer/subscribe.js";
import { manualClock } from "./helpers/clock.js";
import type { ManualClock } from "./helpers/clock.js";
import { makeEnvelope, produce } from "./helpers/produce.js";

const SCHEMA = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", required: ["name"], properties: { name: { type: "string" } } };
const ev = events({ service: "sample", schemaBase: "https://schemas.example.test/sample", aggregates: ["example"], types: [] });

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

interface Fixture {
  topic: string;
  type: string;
  subscriber: string;
  tenant: string;
}

async function fresh(): Promise<Fixture> {
  n += 1;
  const topic = `ev.sample.q${n}`;
  const type = `sample.q${n}.created.v1`;
  mkdirSync(join(schemasDir, type), { recursive: true });
  writeFileSync(join(schemasDir, type, "1.json"), JSON.stringify(SCHEMA));
  await kafka.createTopic(topic, 1);
  return { topic, type, subscriber: `sample.q${n}`, tenant: randomUUID() };
}

/** An outsideTransaction consumer with a manual clock and no jitter (random 0.5), so a wait is exactly the schedule's. */
async function start(f: Fixture, handle: OutsideHandler): Promise<{ sub: Subscription; clock: ManualClock }> {
  const clock = manualClock();
  const sub = subscribeWith(
    {
      db,
      subscriber: f.subscriber,
      topics: [f.topic],
      handlers: [{ mode: "outsideTransaction", topic: f.topic, type: f.type, schemas: schemasDir, handle }],
      kafka: { brokers: [kafka.bootstrap] },
      retryDelayMs: 50,
      retries: { clock, random: () => 0.5 },
    },
    {},
  );
  subs.push(sub);
  await sub.start();
  return { sub, clock };
}

const rec = (f: Fixture, key: string): { envelope: ReturnType<typeof makeEnvelope>; data: unknown } => ({
  envelope: makeEnvelope({ type: f.type, tenantid: f.tenant, source: "sample", subject: key }),
  data: { name: "n" },
});

const parked = (f: Fixture): Promise<number> => count("chassis_parked", `subscriber = '${f.subscriber}'`);
const inbox = (f: Fixture): Promise<number> => count("chassis_inbox", `subscriber = '${f.subscriber}'`);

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
  emptyService = mkdtempSync(join(tmpdir(), "outside-retry-"));
  schemasDir = mkdtempSync(join(tmpdir(), "outside-retry-schemas-"));
  mkdirSync(join(emptyService, "migrations"));
  const settings = { host: pg.host, port: pg.port, poolMax: 6, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir: emptyService });
  db = createDb({ service: "sample", settings, password: pg.password, extensions: [ev.extension] });
}, 300_000);

afterAll(async () => {
  await Promise.all(subs.map((s) => s.stop()));
  await db?.destroy();
  await Promise.all([pg?.stop(), kafka?.stop()]);
  if (emptyService) rmSync(emptyService, { recursive: true, force: true });
  if (schemasDir) rmSync(schemasDir, { recursive: true, force: true });
}, 120_000);

describe("retry of outsideTransaction records", () => {
  it("a parked outside record is retried by the timer, writes one inbox row and leaves no parked row", async () => {
    const f = await fresh();
    let failing = true;
    const ran: string[] = [];
    const { clock } = await start(f, async ({ message, commit, connection }) => {
      ran.push(message.envelope.id);
      if (failing) throw new Error("openfga is down");
      await commit(connection);
    });
    const a = rec(f, "A");
    await produce(kafka.bootstrap, f.topic, [a]);
    await waitFor("the record to be parked", async () => (await parked(f)) === 1);
    await waitFor("a retry to be scheduled", () => clock.waits.length === 1);
    expect(clock.waits).toEqual([1000]);
    failing = false;
    clock.advance(1000);
    await waitFor("the retry to handle the record", async () => (await parked(f)) === 0);
    expect(ran).toEqual([a.envelope.id, a.envelope.id]);
    expect(await count("chassis_inbox", `subscriber = '${f.subscriber}' and id = '${a.envelope.id}'`)).toBe(1);
    expect(await lockIsFree(f.subscriber, "A")).toBe(true);
  }, 180_000);

  it("a retry that fails again counts the attempt, keeps the row and frees the lock", async () => {
    const f = await fresh();
    const { clock } = await start(f, async () => {
      throw new Error("still down");
    });
    await produce(kafka.bootstrap, f.topic, [rec(f, "A")]);
    await waitFor("the record to be parked", async () => (await parked(f)) === 1);
    await waitFor("a retry to be scheduled", () => clock.waits.length === 1);
    clock.advance(1000);
    await waitFor("the failed retry to be counted", async () => (await count("chassis_parked", `subscriber = '${f.subscriber}' and attempts = 2`)) === 1);
    await waitFor("the next wait", () => clock.waits.length === 2);
    expect(clock.waits).toEqual([1000, 5000]);
    expect(await inbox(f)).toBe(0);
    expect(await lockIsFree(f.subscriber, "A")).toBe(true);
  }, 180_000);

  it("the live path still waits behind a parked record of its key", async () => {
    const f = await fresh();
    const ran: string[] = [];
    const { clock } = await start(f, async ({ message, commit, connection }) => {
      ran.push(message.envelope.id);
      if (ran.length === 1) throw new Error("down");
      await commit(connection);
    });
    const [a1, a2] = [rec(f, "A"), rec(f, "A")] as const;
    await produce(kafka.bootstrap, f.topic, [a1, a2]);
    await waitFor("both records to be parked", async () => (await parked(f)) === 2);
    // The second record did not run its handler: it was parked behind the first.
    expect(ran).toEqual([a1.envelope.id]);
    await waitFor("a retry to be scheduled", () => clock.waits.length >= 1);
    clock.advance(1000);
    await waitFor("both to be handled in order", async () => (await parked(f)) === 0);
    expect(ran).toEqual([a1.envelope.id, a1.envelope.id, a2.envelope.id]);
    expect(await inbox(f)).toBe(2);
  }, 180_000);
});
