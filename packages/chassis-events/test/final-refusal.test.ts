import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import type { ChassisLogger } from "@outer-pale/chassis-core";
import { startTestKafka, startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestKafka, TestPostgres } from "@outer-pale/chassis-testing";
import { EVENT_CODES, FINAL_REFUSAL, isFinalRefusal } from "../src/index.js";
import type { Handler } from "../src/index.js";
import { subscribeWith } from "../src/consumer/subscribe.js";
import type { Subscription } from "../src/consumer/subscribe.js";
import { manualClock } from "./helpers/clock.js";
import type { ManualClock } from "./helpers/clock.js";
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

const refusal = (): Error => Object.assign(new Error("refused"), { [FINAL_REFUSAL]: true });

interface Run {
  logs: { message: string; fields: Record<string, unknown> }[];
  reports: Record<string, unknown>[];
  clock: ManualClock;
  f: { topic: string; type: string; subscriber: string; tenant: string };
}

/** Writes a probe row, then throws `error`; the probe table lets a test see whether the handler's transaction committed. */
async function runRefusing(error: (call: number) => Error): Promise<Run> {
  n += 1;
  const f = { topic: `ev.sample.r${n}`, type: `sample.r${n}.created.v1`, subscriber: `sample.r${n}`, tenant: randomUUID() };
  mkdirSync(join(schemasDir, f.type), { recursive: true });
  writeFileSync(join(schemasDir, f.type, "1.json"), JSON.stringify(SCHEMA));
  await kafka.createTopic(f.topic, 1);
  const logs: Run["logs"] = [];
  const reports: Record<string, unknown>[] = [];
  let calls = 0;
  const clock = manualClock();
  const handle: Handler = async (trx, m) => {
    await sql`insert into refusal_probe (subscriber) values (${f.subscriber})`.execute(trx);
    void m;
    calls += 1;
    throw error(calls);
  };
  const sub = subscribeWith(
    {
      db,
      subscriber: f.subscriber,
      topics: [f.topic],
      handlers: [{ topic: f.topic, type: f.type, schemas: schemasDir, handle }],
      kafka: { brokers: [kafka.bootstrap] },
      retryDelayMs: 50,
      retries: { clock, random: () => 0.5 },
      reportLogger: { error: (fields: Record<string, unknown>) => void reports.push(fields) } as unknown as ChassisLogger,
      logger: {
        warn: (message, fields = {}) => void logs.push({ message, fields }),
        error: (message, fields = {}) => void logs.push({ message, fields }),
      },
    },
    {},
  );
  subs.push(sub);
  await sub.start();
  await produce(kafka.bootstrap, f.topic, [{ envelope: makeEnvelope({ type: f.type, tenantid: f.tenant, source: "sample", subject: "K" }), data: { name: "n" } }]);
  await waitFor("the offset to pass the record", async () => (await committed(f.subscriber, f.topic)) === 1);
  return { logs, reports, clock, f };
}

beforeAll(async () => {
  [pg, kafka] = await Promise.all([startTestPostgres({ services: ["sample"] }), startTestKafka()]);
  emptyService = mkdtempSync(join(tmpdir(), "refusal-"));
  schemasDir = mkdtempSync(join(tmpdir(), "refusal-schemas-"));
  mkdirSync(join(emptyService, "migrations"));
  const settings = { host: pg.host, port: pg.port, poolMax: 4, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir: emptyService });
  await q("create table refusal_probe (subscriber text not null)");
  await q("grant insert, select on refusal_probe to sample_app");
  db = createDb({ service: "sample", settings, password: pg.password });
}, 300_000);

afterAll(async () => {
  await Promise.all(subs.map((s) => s.stop()));
  await db?.destroy();
  await Promise.all([pg?.stop(), kafka?.stop()]);
  if (emptyService) rmSync(emptyService, { recursive: true, force: true });
  if (schemasDir) rmSync(schemasDir, { recursive: true, force: true });
}, 120_000);

describe("final refusal", () => {
  it("marker is recognised only when set", () => {
    expect(isFinalRefusal(refusal())).toBe(true);
    expect(isFinalRefusal(new Error("x"))).toBe(false);
    expect(isFinalRefusal(null)).toBe(false);
    expect(isFinalRefusal("refused")).toBe(false);
  });

  it("final-refusal-not-parked", async () => {
    const r = await runRefusing(refusal);
    expect(await count("chassis_parked", `subscriber = '${r.f.subscriber}'`)).toBe(0);
    expect(await count("chassis_inbox", `subscriber = '${r.f.subscriber}'`)).toBe(1);
    expect(await count("chassis_delivery", `subscriber = '${r.f.subscriber}'`)).toBe(0);
  }, 180_000);

  it("final-refusal-rolls-back", async () => {
    const r = await runRefusing(refusal);
    expect(await count("refusal_probe", `subscriber = '${r.f.subscriber}'`)).toBe(0);
  }, 180_000);

  it("final-refusal-no-report", async () => {
    const r = await runRefusing(refusal);
    expect(r.reports).toEqual([]);
  }, 180_000);

  it("final-refusal-event-code", async () => {
    const r = await runRefusing(refusal);
    expect(r.logs.filter((l) => l.fields.code === EVENT_CODES.finalRefusal).length).toBe(1);
    expect(r.logs.some((l) => l.fields.code === EVENT_CODES.parked)).toBe(false);
  }, 180_000);

  it("unmarked-error-still-parks", async () => {
    const r = await runRefusing(() => new Error("poison"));
    expect(await count("chassis_parked", `subscriber = '${r.f.subscriber}'`)).toBe(1);
    expect(await count("chassis_inbox", `subscriber = '${r.f.subscriber}'`)).toBe(0);
    expect(r.reports.length).toBe(1);
  }, 180_000);

  it("final-refusal-on-retry: a refusal thrown by a parked record's retry ends it, not counted as a failure (03-04)", async () => {
    const r = await runRefusing((call) => (call === 1 ? new Error("poison") : refusal()));
    await waitFor("the first wait", () => r.clock.waits.length === 1);
    r.clock.advance(1000);
    await waitFor("the parked row to go", async () => (await count("chassis_parked", `subscriber = '${r.f.subscriber}'`)) === 0);
    expect(await count("chassis_inbox", `subscriber = '${r.f.subscriber}'`)).toBe(1);
    expect(r.logs.filter((l) => l.fields.code === EVENT_CODES.finalRefusal).length).toBe(1);
    expect(r.clock.pending()).toBe(0);
    expect(r.reports.length).toBe(1);
  }, 180_000);

  it("nul-in-error-parks: an error message with NUL is parked with the NUL removed, and the partition moves on (03-11)", async () => {
    const r = await runRefusing(() => new Error("bad\u0000byte"));
    expect(await q(`select last_error from chassis_parked where subscriber = '${r.f.subscriber}'`)).toBe("badbyte");
  }, 180_000);
});
