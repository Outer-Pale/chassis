import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import { startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestPostgres } from "@outer-pale/chassis-testing";
import { discard, events, redrive } from "../src/index.js";
import type { Envelope, OutsideHandler } from "../src/index.js";
import { buildHeaders } from "../src/headers.js";
import { createRetrier } from "../src/consumer/retry.js";
import { resolveRedriveHandlers } from "../src/consumer/redrive.js";
import { manualClock } from "./helpers/clock.js";
import { makeEnvelope } from "./helpers/produce.js";

const SCHEMA = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", required: ["name"], properties: { name: { type: "string" } } };
const ev = events({ service: "sample", schemaBase: "https://schemas.example.test", aggregates: ["example"], types: [] });

let pg: TestPostgres;
let emptyService: string;
let schemasDir: string;
let db: Db;
let n = 0;

const q = (text: string): Promise<string> => pg.admin(text, "sample");
const count = async (table: string, where = "true"): Promise<number> => Number(await q(`select count(*) from ${table} where ${where}`));

interface Fixture {
  topic: string;
  type: string;
  subscriber: string;
  tenant: string;
}

async function fresh(): Promise<Fixture> {
  n += 1;
  const type = `sample.w${n}.created.v1`;
  mkdirSync(join(schemasDir, type), { recursive: true });
  writeFileSync(join(schemasDir, type, "1.json"), JSON.stringify(SCHEMA));
  return { topic: `ev.sample.w${n}`, type, subscriber: `sample.w${n}`, tenant: randomUUID() };
}

const rec = (f: Fixture, key: string): { envelope: Envelope; data: unknown } => ({
  envelope: makeEnvelope({ type: f.type, tenantid: f.tenant, source: "sample", subject: key }),
  data: { name: "n" },
});

/** Parks a record by hand, as the consumer would: `order` is its place in the order parked. */
async function park(f: Fixture, key: string, r: { envelope: Envelope; data: unknown }, order: number): Promise<void> {
  await db.pool.query(
    `insert into chassis_parked (subscriber, partition_key, topic, kafka_partition, kafka_offset, headers, body, attempts, last_error, parked_at)
     values ($1, $2, $3, 0, $4, $5::jsonb, $6::jsonb, 1, 'boom', now() - make_interval(secs => 100 - $7))`,
    [f.subscriber, key, f.topic, order, JSON.stringify(buildHeaders(r.envelope)), JSON.stringify(r.data), order],
  );
}

const handlers = (f: Fixture, handle: OutsideHandler) => [{ mode: "outsideTransaction" as const, topic: f.topic, type: f.type, handle, schemas: schemasDir }];
const parked = (f: Fixture): Promise<number> => count("chassis_parked", `subscriber = '${f.subscriber}'`);
const inbox = (f: Fixture): Promise<number> => count("chassis_inbox", `subscriber = '${f.subscriber}'`);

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
  pg = await startTestPostgres({ services: ["sample"] });
  emptyService = mkdtempSync(join(tmpdir(), "outside-redrive-"));
  schemasDir = mkdtempSync(join(tmpdir(), "outside-redrive-schemas-"));
  mkdirSync(join(emptyService, "migrations"));
  const settings = { host: pg.host, port: pg.port, poolMax: 8, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir: emptyService });
  db = createDb({ service: "sample", settings, password: pg.password, extensions: [ev.extension] });
}, 300_000);

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
  if (emptyService) rmSync(emptyService, { recursive: true, force: true });
  if (schemasDir) rmSync(schemasDir, { recursive: true, force: true });
}, 120_000);

describe("redrive of outsideTransaction records", () => {
  it("outside-redrive-in-order", async () => {
    const f = await fresh();
    const [a1, a2] = [rec(f, "A"), rec(f, "A")] as const;
    // Parked out of insert order on purpose: the order is the order parked.
    await park(f, "A", a2, 2);
    await park(f, "A", a1, 1);
    const ran: string[] = [];
    const result = await redrive({
      db,
      subscriber: f.subscriber,
      key: "A",
      handlers: handlers(f, async ({ message, commit, connection }) => {
        ran.push(message.envelope.id);
        await commit(connection);
      }),
    });
    expect(result).toEqual({ handled: 2 });
    expect(ran).toEqual([a1.envelope.id, a2.envelope.id]);
    expect(await inbox(f)).toBe(2);
    expect(await parked(f)).toBe(0);
    expect(await lockIsFree(f.subscriber, "A")).toBe(true);
  }, 120_000);

  it("outside-redrive-stops-at-failure", async () => {
    const f = await fresh();
    const [a1, a2] = [rec(f, "A"), rec(f, "A")] as const;
    await park(f, "A", a1, 1);
    await park(f, "A", a2, 2);
    const result = await redrive({
      db,
      subscriber: f.subscriber,
      key: "A",
      handlers: handlers(f, async () => {
        throw new Error("openfga is still down");
      }),
    });
    expect(result.handled).toBe(0);
    expect(result.failure).toMatchObject({ ceId: a1.envelope.id, offset: 1n, reason: "openfga is still down" });
    expect(await parked(f)).toBe(2);
    expect(await inbox(f)).toBe(0);
    expect(await lockIsFree(f.subscriber, "A")).toBe(true);
  }, 120_000);

  it("outside-retry-throw-frees-lock", async () => {
    const f = await fresh();
    await park(f, "A", rec(f, "A"), 1);
    const clock = manualClock();
    const retrier = createRetrier({
      db,
      subscriber: f.subscriber,
      handlers: resolveRedriveHandlers(
        handlers(f, async () => {
          throw new Error("boom in retry");
        }),
      ),
      logger: { warn: () => undefined, error: () => undefined },
      clock,
      random: () => 0.5,
    });
    // The start-up scan schedules the key's first retry on the manual clock; advancing it runs the retry.
    await retrier.start();
    expect(clock.waits).toEqual([1000]);
    clock.advance(1000);
    const end = Date.now() + 60_000;
    while ((await count("chassis_parked", `subscriber = '${f.subscriber}' and attempts = 2`)) === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}' and attempts = 2 and last_error = 'boom in retry'`)).toBe(1);
    expect(await inbox(f)).toBe(0);
    expect(await lockIsFree(f.subscriber, "A")).toBe(true);
    await retrier.stop();
  }, 120_000);

  it("outside-duplicate-clears-parked", async () => {
    const f = await fresh();
    const a = rec(f, "A");
    await park(f, "A", a, 1);
    await q(`insert into chassis_inbox (subscriber, source, id) values ('${f.subscriber}', 'sample', '${a.envelope.id}')`);
    let called = 0;
    const result = await redrive({
      db,
      subscriber: f.subscriber,
      key: "A",
      handlers: handlers(f, async ({ commit }) => {
        called += 1;
        await commit();
      }),
    });
    expect(result).toEqual({ handled: 1 });
    expect(called).toBe(0);
    expect(await parked(f)).toBe(0);
    expect(await inbox(f)).toBe(1);
  }, 120_000);

  it("discard-unchanged", async () => {
    const f = await fresh();
    const [a1, a2] = [rec(f, "A"), rec(f, "A")] as const;
    await park(f, "A", a1, 1);
    await park(f, "A", a2, 2);
    const before = await count("chassis_outbox");
    const gone = await discard({ db, service: "sample", subscriber: f.subscriber, key: "A", reason: "poison" });
    expect(gone).toMatchObject({ ceId: a1.envelope.id, offset: 1n });
    expect(await parked(f)).toBe(1);
    expect(await count("chassis_outbox")).toBe(before + 1);
    expect(await count("chassis_outbox", "type = 'sample.audit.discard.v1' and kind = 'audit'")).toBeGreaterThan(0);
  }, 120_000);
});
