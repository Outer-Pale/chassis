import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import { startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestPostgres } from "@outer-pale/chassis-testing";
import { FINAL_REFUSAL, events, redrive } from "../src/index.js";
import type { Envelope, Handler, OutsideHandler } from "../src/index.js";
import { buildHeaders } from "../src/headers.js";
import { createRetrier } from "../src/consumer/retry.js";
import { resolveRedriveHandlers } from "../src/consumer/redrive.js";
import { manualClock } from "./helpers/clock.js";
import { makeEnvelope } from "./helpers/produce.js";

// Skeleton review 03-04 (a final refusal on redrive ends the record) and 03-11 (error text on the retry path is stripped
// of NUL and capped at 1000 characters). Parked rows are written by hand, as redrive.test.ts does: Postgres only.

const SCHEMA = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", required: ["name"], properties: { name: { type: "string" } } };
const ev = events({ service: "sample", schemaBase: "https://schemas.example.test", aggregates: ["example"], types: [] });

let pg: TestPostgres;
let emptyService: string;
let schemasDir: string;
let db: Db;
let n = 0;

const q = (text: string): Promise<string> => pg.admin(text, "sample");
const count = async (table: string, where = "true"): Promise<number> => Number(await q(`select count(*) from ${table} where ${where}`));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const refusal = (): Error => Object.assign(new Error("refused"), { [FINAL_REFUSAL]: true });

interface Fixture {
  topic: string;
  type: string;
  subscriber: string;
  tenant: string;
}

async function fresh(): Promise<Fixture> {
  n += 1;
  const type = `sample.jit${n}.created.v1`;
  mkdirSync(join(schemasDir, type), { recursive: true });
  writeFileSync(join(schemasDir, type, "1.json"), JSON.stringify(SCHEMA));
  return { topic: `ev.sample.jit${n}`, type, subscriber: `sample.jit${n}`, tenant: randomUUID() };
}

const rec = (f: Fixture, key: string): { envelope: Envelope; data: unknown } => ({
  envelope: makeEnvelope({ type: f.type, tenantid: f.tenant, source: "sample", subject: key }),
  data: { name: "n" },
});

async function park(f: Fixture, key: string, r: { envelope: Envelope; data: unknown }, order: number): Promise<void> {
  await db.pool.query(
    `insert into chassis_parked (subscriber, partition_key, topic, kafka_partition, kafka_offset, headers, body, attempts, last_error, parked_at)
     values ($1, $2, $3, 0, $4, $5::jsonb, $6::jsonb, 1, 'boom', now() - make_interval(secs => 100 - $7))`,
    [f.subscriber, key, f.topic, order, JSON.stringify(buildHeaders(r.envelope)), JSON.stringify(r.data), order],
  );
}

const parked = (f: Fixture): Promise<number> => count("chassis_parked", `subscriber = '${f.subscriber}'`);
const inbox = (f: Fixture): Promise<number> => count("chassis_inbox", `subscriber = '${f.subscriber}'`);

beforeAll(async () => {
  pg = await startTestPostgres({ services: ["sample"] });
  emptyService = mkdtempSync(join(tmpdir(), "jit-parked-"));
  schemasDir = mkdtempSync(join(tmpdir(), "jit-parked-schemas-"));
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

describe("parked records after the skeleton review", () => {
  it("redrive-final-refusal: a refused record is dropped (inbox in, parked out) and redrive goes on to the next record of the key", async () => {
    const f = await fresh();
    const [a1, a2] = [rec(f, "A"), rec(f, "A")] as const;
    await park(f, "A", a1, 1);
    await park(f, "A", a2, 2);
    const ran: string[] = [];
    const handle: Handler = async (_trx, m) => {
      ran.push(m.envelope.id);
      if (m.envelope.id === a1.envelope.id) throw refusal();
    };
    const result = await redrive({ db, subscriber: f.subscriber, key: "A", handlers: [{ topic: f.topic, type: f.type, handle, schemas: schemasDir }] });
    expect(result.failure).toBeUndefined();
    expect(result.handled).toBe(2);
    expect(ran).toEqual([a1.envelope.id, a2.envelope.id]);
    expect(await parked(f)).toBe(0);
    expect(await inbox(f)).toBe(2);
  }, 120_000);

  it("outside-redrive-final-refusal: an outsideTransaction refusal on redrive drops the record instead of stopping redrive", async () => {
    const f = await fresh();
    const [a1, a2] = [rec(f, "A"), rec(f, "A")] as const;
    await park(f, "A", a1, 1);
    await park(f, "A", a2, 2);
    const handle: OutsideHandler = async ({ message, commit, connection }) => {
      if (message.envelope.id === a1.envelope.id) throw refusal();
      await commit(connection);
    };
    const result = await redrive({ db, subscriber: f.subscriber, key: "A", handlers: [{ mode: "outsideTransaction" as const, topic: f.topic, type: f.type, handle, schemas: schemasDir }] });
    expect(result.failure).toBeUndefined();
    expect(result.handled).toBe(2);
    expect(await parked(f)).toBe(0);
    expect(await inbox(f)).toBe(2);
  }, 120_000);

  it("retry-error-text: a retry's error with NUL bytes is stored without them, capped at 1000 characters, and counted", async () => {
    const f = await fresh();
    await park(f, "A", rec(f, "A"), 1);
    const clock = manualClock();
    const warnings: string[] = [];
    const retrier = createRetrier({
      db,
      subscriber: f.subscriber,
      handlers: resolveRedriveHandlers([
        {
          topic: f.topic,
          type: f.type,
          schemas: schemasDir,
          handle: async () => {
            throw new Error(`still\u0000down ${"x".repeat(2000)}`);
          },
        },
      ]),
      logger: { warn: (message) => void warnings.push(message), error: (message) => void warnings.push(message) },
      clock,
      random: () => 0.5,
    });
    await retrier.start();
    expect(clock.waits).toEqual([1000]);
    clock.advance(1000);
    const end = Date.now() + 60_000;
    while ((await count("chassis_parked", `subscriber = '${f.subscriber}' and last_error <> 'boom'`)) === 0 && Date.now() < end) await sleep(100);
    const lastError = await q(`select last_error from chassis_parked where subscriber = '${f.subscriber}'`);
    expect(lastError.startsWith("stilldown x")).toBe(true);
    expect(lastError.includes("\u0000")).toBe(false);
    expect(lastError.length).toBe(1000);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}' and attempts = 2`)).toBe(1);
    expect(warnings).not.toContain("retry of a parked key failed before its handler");
    await retrier.stop();
  }, 120_000);
});
