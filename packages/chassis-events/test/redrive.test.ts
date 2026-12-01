import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import { startTestKafka, startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestKafka, TestPostgres } from "@outer-pale/chassis-testing";
import { discard, events, redrive } from "../src/index.js";
import { redriveCli } from "../src/consumer/redrive-cli.js";
import type { Envelope, Handler } from "../src/index.js";
import { buildHeaders } from "../src/headers.js";
import { subscribeWith } from "../src/consumer/subscribe.js";
import type { Subscription } from "../src/consumer/subscribe.js";
import { manualClock } from "./helpers/clock.js";
import { makeEnvelope, produce } from "./helpers/produce.js";

const SCHEMA = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", required: ["name"], properties: { name: { type: "string" } } };
const ev = events({ service: "sample", schemaBase: "https://schemas.example.test", aggregates: ["example"], types: [] });

let pg: TestPostgres;
let kafka: TestKafka;
let emptyService: string;
let schemasDir: string;
let db: Db;
let plainDb: Db;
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
  const topic = `ev.sample.d${n}`;
  const type = `sample.d${n}.created.v1`;
  mkdirSync(join(schemasDir, type), { recursive: true });
  writeFileSync(join(schemasDir, type, "1.json"), JSON.stringify(SCHEMA));
  await kafka.createTopic(topic, 1);
  return { topic, type, subscriber: `sample.d${n}`, tenant: randomUUID() };
}

const rec = (f: Fixture, key: string): { envelope: Envelope; data: unknown } => ({
  envelope: makeEnvelope({ type: f.type, tenantid: f.tenant, source: "sample", subject: key }),
  data: { name: "n" },
});

/** Parks a record by hand, as the consumer would: `order` is its place in the order parked (offset and parked_at follow it). */
async function park(f: Fixture, key: string, r: { envelope: Envelope; data: unknown }, order: number): Promise<void> {
  await db.pool.query(
    `insert into chassis_parked (subscriber, partition_key, topic, kafka_partition, kafka_offset, headers, body, attempts, last_error, parked_at)
     values ($1, $2, $3, 0, $4, $5::jsonb, $6::jsonb, 1, 'boom', now() - make_interval(secs => 100 - $7))`,
    [f.subscriber, key, f.topic, order, JSON.stringify(buildHeaders(r.envelope)), JSON.stringify(r.data), order],
  );
}

const handlers = (f: Fixture, handle: Handler) => [{ topic: f.topic, type: f.type, handle, schemas: schemasDir }];
const parked = (f: Fixture): Promise<number> => count("chassis_parked", `subscriber = '${f.subscriber}'`);
const inbox = (f: Fixture): Promise<number> => count("chassis_inbox", `subscriber = '${f.subscriber}'`);

beforeAll(async () => {
  [pg, kafka] = await Promise.all([startTestPostgres({ services: ["sample"] }), startTestKafka()]);
  emptyService = mkdtempSync(join(tmpdir(), "redrive-"));
  schemasDir = mkdtempSync(join(tmpdir(), "redrive-schemas-"));
  mkdirSync(join(emptyService, "migrations"));
  const settings = { host: pg.host, port: pg.port, poolMax: 8, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir: emptyService });
  db = createDb({ service: "sample", settings, password: pg.password, extensions: [ev.extension] });
  plainDb = createDb({ service: "sample", settings, password: pg.password });
}, 300_000);

afterAll(async () => {
  await Promise.all(subs.map((s) => s.stop()));
  await Promise.all([db?.destroy(), plainDb?.destroy()]);
  await Promise.all([pg?.stop(), kafka?.stop()]);
  if (emptyService) rmSync(emptyService, { recursive: true, force: true });
  if (schemasDir) rmSync(schemasDir, { recursive: true, force: true });
}, 120_000);

describe("redrive", () => {
  it("redrive in order", async () => {
    const f = await fresh();
    const [a1, a2, a3] = [rec(f, "A"), rec(f, "A"), rec(f, "A")] as const;
    // Parked out of insert order on purpose: the order is the order parked, not the order of the rows in the table.
    await park(f, "A", a3, 3);
    await park(f, "A", a1, 1);
    await park(f, "A", a2, 2);
    const ran: string[] = [];
    const result = await redrive({ db, subscriber: f.subscriber, key: "A", handlers: handlers(f, async (_trx, m) => void ran.push(m.envelope.id)) });
    expect(result).toEqual({ handled: 3 });
    expect(ran).toEqual([a1.envelope.id, a2.envelope.id, a3.envelope.id]);
    expect(await inbox(f)).toBe(3);
    expect(await parked(f)).toBe(0);
  }, 120_000);

  it("a record the inbox shows as handled is cleared, not run again", async () => {
    const f = await fresh();
    const [a1, a2] = [rec(f, "A"), rec(f, "A")] as const;
    await park(f, "A", a1, 1);
    await park(f, "A", a2, 2);
    await q(`insert into chassis_inbox (subscriber, source, id) values ('${f.subscriber}', 'sample', '${a1.envelope.id}')`);
    const ran: string[] = [];
    const result = await redrive({ db, subscriber: f.subscriber, key: "A", handlers: handlers(f, async (_trx, m) => void ran.push(m.envelope.id)) });
    expect(result.handled).toBe(2);
    expect(ran).toEqual([a2.envelope.id]);
    expect(await parked(f)).toBe(0);
  }, 120_000);

  it("stops at the first failure, leaves it and what is behind parked, and loses none", async () => {
    const f = await fresh();
    const [a1, a2, a3] = [rec(f, "A"), rec(f, "A"), rec(f, "A")] as const;
    await park(f, "A", a1, 1);
    await park(f, "A", a2, 2);
    await park(f, "A", a3, 3);
    const ran: string[] = [];
    let failing = true;
    const handle: Handler = async (_trx, m) => {
      if (failing && m.envelope.id === a2.envelope.id) throw new Error("still poison");
      ran.push(m.envelope.id);
    };
    const first = await redrive({ db, subscriber: f.subscriber, key: "A", handlers: handlers(f, handle) });
    expect(first.handled).toBe(1);
    expect(first.failure).toMatchObject({ ceId: a2.envelope.id, offset: 2n, reason: "still poison" });
    expect(await parked(f)).toBe(2);
    expect(await inbox(f)).toBe(1);
    failing = false;
    const second = await redrive({ db, subscriber: f.subscriber, key: "A", handlers: handlers(f, handle) });
    expect(second).toEqual({ handled: 2 });
    expect(ran).toEqual([a1.envelope.id, a2.envelope.id, a3.envelope.id]);
    expect(await parked(f)).toBe(0);
  }, 120_000);

  it("redrive-and-consumer-serialise", async () => {
    const f = await fresh();
    let failing = true;
    const ran: string[] = [];
    const handle: Handler = async (_trx, m) => {
      if (failing) throw new Error("down");
      ran.push(m.envelope.id);
    };
    const sub = subscribeWith(
      {
        db,
        subscriber: f.subscriber,
        topics: [f.topic],
        handlers: handlers(f, handle),
        kafka: { brokers: [kafka.bootstrap] },
        retryDelayMs: 50,
        // No retry timer ever fires: only redrive moves the key.
        retries: { clock: manualClock(), random: () => 0.5 },
      },
      {},
    );
    subs.push(sub);
    await sub.start();
    const [a1, a2, a3, a4] = [rec(f, "A"), rec(f, "A"), rec(f, "A"), rec(f, "A")] as const;
    await produce(kafka.bootstrap, f.topic, [a1, a2, a3]);
    await waitFor("A1 to A3 to be parked", async () => (await parked(f)) === 3);
    failing = false;

    // The barrier holds the redrive inside A1's transaction, which holds the key lock.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const atBarrier = new Promise<void>((resolve) => (reached = resolve));
    const redriven = redrive({
      db,
      subscriber: f.subscriber,
      key: "A",
      handlers: handlers(f, async (trx, m) => {
        if (m.envelope.id === a1.envelope.id) {
          reached();
          await held;
        }
        await handle(trx, m);
      }),
    });
    await atBarrier;
    await produce(kafka.bootstrap, f.topic, [a4]);
    await waitFor("the consumer to wait for the key lock", async () => (await count("pg_locks", "locktype = 'advisory' and not granted")) >= 1);
    release();
    const result = await redriven;

    expect(result.failure).toBeUndefined();
    await waitFor("every record handled", async () => (await parked(f)) === 0 && ran.length === 4);
    expect(ran).toEqual([a1, a2, a3, a4].map((r) => r.envelope.id));
    expect(await inbox(f)).toBe(4);
  }, 240_000);
});

describe("no-redrive-route", () => {
  it("chassis-events has no fastify dependency and registers no route", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      expect(Object.keys(pkg[field] ?? {}).filter((d) => d === "fastify" || d.startsWith("@fastify/"))).toEqual([]);
    }
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
    for (const file of files(join(root, "src"))) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/fastify/i);
      expect(text, file).not.toMatch(/\.route\(/);
    }
  });
});

describe("discard", () => {
  it("discard-is-audited", async () => {
    const f = await fresh();
    const [a1, a2] = [rec(f, "A"), rec(f, "A")] as const;
    await park(f, "A", a1, 1);
    await park(f, "A", a2, 2);
    const before = await count("chassis_outbox");
    const gone = await discard({ db, service: "sample", subscriber: f.subscriber, key: "A", reason: "poison" });
    expect(gone).toMatchObject({ ceId: a1.envelope.id, offset: 1n });
    // Only the head is gone.
    expect(await parked(f)).toBe(1);
    expect(await count("chassis_parked", `subscriber = '${f.subscriber}' and kafka_offset = 2`)).toBe(1);
    expect(await count("chassis_outbox")).toBe(before + 1);
    const row = JSON.parse((await q("select row_to_json(t) from (select kind, topic, type, ce_tenantid, ce_authid, payload from chassis_outbox order by seq desc limit 1) t")) || "{}") as Record<string, unknown>;
    expect(row).toMatchObject({
      kind: "audit",
      topic: "audit.sample",
      type: "sample.audit.discard.v1",
      ce_tenantid: f.tenant,
      ce_authid: "svc:sample",
      payload: { subscriber: f.subscriber, partitionKey: "A", topic: f.topic, kafkaPartition: 0, kafkaOffset: 1, ceId: a1.envelope.id, reason: "poison" },
    });
    // Nothing handled, nothing in the inbox: a discard is not a handling.
    expect(await inbox(f)).toBe(0);
  }, 120_000);

  it("a discard that cannot write its audit record removes nothing", async () => {
    const f = await fresh();
    await park(f, "A", rec(f, "A"), 1);
    await expect(discard({ db: plainDb, service: "sample", subscriber: f.subscriber, key: "A" })).rejects.toThrow(/events extension/);
    expect(await parked(f)).toBe(1);
  }, 120_000);

  it("nothing parked, nothing discarded", async () => {
    const f = await fresh();
    expect(await discard({ db, service: "sample", subscriber: f.subscriber, key: "none" })).toBeUndefined();
  }, 120_000);
});

describe("redrive CLI", () => {
  it("prints PASS and exits 0, FAIL and 1 for a subscriber the service does not declare", async () => {
    const f = await fresh();
    const [a1, a2] = [rec(f, "A"), rec(f, "A")] as const;
    await park(f, "A", a1, 1);
    await park(f, "A", a2, 2);
    const dir = mkdtempSync(join(tmpdir(), "redrive-cli-"));
    const events = {
      schemaBase: "https://schemas.example.test/sample",
      aggregates: ["example"],
      types: [],
      commands: [],
      audits: [],
      subscriptions: [{ subscriber: f.subscriber, topic: f.topic, mode: "inTransaction", types: [] }],
      commandTargets: [],
      acceptsCommandsFrom: [],
    };
    const main = join(dir, "main.mjs");
    writeFileSync(
      main,
      `import { defineService } from ${JSON.stringify(import.meta.resolve("@outer-pale/chassis-core"))};
export const service = defineService({ name: "sample", config: { schema: { type: "object", properties: {} }, file: ${JSON.stringify(join(dir, "c.yaml"))} }, http: { routes: [] }, events: ${JSON.stringify(events)} });
await service.start();
`,
    );
    const wiring = join(dir, "wiring.mjs");
    writeFileSync(wiring, `export const wiring = () => globalThis[Symbol.for("test.redrive.wiring")];\n`);
    const ran: string[] = [];
    (globalThis as Record<symbol, unknown>)[Symbol.for("test.redrive.wiring")] = { db, handlers: handlers(f, async (_trx, m) => void ran.push(m.envelope.id)), close: async () => undefined };
    const out: string[] = [];
    const code = await redriveCli(["--service", main, "--wiring", wiring, f.subscriber, "A"], (s) => void out.push(s));
    expect(out.join(""), out.join("")).toBe(`PASS redrive ${f.subscriber} A: 2 handled\n`);
    expect(code).toBe(0);
    expect(ran).toEqual([a1.envelope.id, a2.envelope.id]);
    const out2: string[] = [];
    // A module is imported once per process, so the second capture needs its own copy of the main file.
    const main2 = join(dir, "main2.mjs");
    writeFileSync(main2, readFileSync(main, "utf8"));
    expect(await redriveCli(["--service", main2, "--wiring", wiring, "sample.nope", "A"], (s) => void out2.push(s))).toBe(1);
    expect(out2.join("")).toContain("declares no subscriber sample.nope");
    expect(await redriveCli([f.subscriber], () => undefined)).toBe(2);
  }, 120_000);
});
