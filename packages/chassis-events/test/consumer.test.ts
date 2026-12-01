import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import Type from "typebox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, defineAggregate, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import { startTestKafka, startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestKafka, TestPostgres } from "@outer-pale/chassis-testing";
import { defineEvent, events } from "../src/index.js";
import type { EventsTrx } from "../src/index.js";
import { subscribeWith } from "../src/consumer/subscribe.js";
import type { SubscribeTestHooks } from "../src/consumer/subscribe.js";
import type { Handler, Subscription } from "../src/consumer/subscribe.js";
import { makeEnvelope, produce } from "./helpers/produce.js";

const examples = defineAggregate({ type: "example", table: "examples" });
const payload = Type.Object({ name: Type.String() });
const defs = ["created", "changed", "deleted"].map((verb) =>
  defineEvent({ type: `sample.example.${verb}.v1`, aggregate: "example", kind: "state", major: 1, rev: 1, schema: payload }),
);
const ev = events({ service: "sample", schemaBase: "https://schemas.example.test", aggregates: ["example"], types: defs });
const TYPE = "sample.example.created.v1";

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

/** The group's committed offset per partition of `topic`, 0 when the group has committed nothing. */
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

/** A fresh topic (its own aggregate), subscriber and tenant, so tests share nothing but the servers. */
async function fresh(): Promise<{ topic: string; subscriber: string; tenant: string; type: string }> {
  n += 1;
  const topic = `ev.sample.t${n}`;
  const type = `sample.t${n}.created.v1`;
  mkdirSync(join(schemasDir, type));
  writeFileSync(join(schemasDir, type, "1.json"), JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", required: ["name"], properties: { name: { type: "string" } } }));
  await kafka.createTopic(topic, 1);
  return { topic, subscriber: `sample.t${n}`, tenant: randomUUID(), type };
}

function start(subscriber: string, topic: string, handlers: Record<string, Handler>, hooks: SubscribeTestHooks = {}): Promise<Subscription> {
  const registrations = Object.entries(handlers).map(([type, handle]) => ({ topic, type, handle, schemas: schemasDir }));
  const sub = subscribeWith({ db, subscriber, topics: [topic], handlers: registrations, kafka: { brokers: [kafka.bootstrap] }, retryDelayMs: 50 }, hooks);
  subs.push(sub);
  return sub.start().then(() => sub);
}

const asEvents = (trx: unknown): EventsTrx => trx as EventsTrx;

beforeAll(async () => {
  [pg, kafka] = await Promise.all([startTestPostgres({ services: ["sample"] }), startTestKafka()]);
  emptyService = mkdtempSync(join(tmpdir(), "consumer-"));
  schemasDir = mkdtempSync(join(tmpdir(), "consumer-schemas-"));
  mkdirSync(join(emptyService, "migrations"));
  const settings = { host: pg.host, port: pg.port, poolMax: 4, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir: emptyService });
  await q(
    `set role sample_owner;
     create table examples (tenant_id text not null, id uuid not null default uuidv7(), version bigint not null default 1, name text not null, primary key (tenant_id, id));
     alter table examples enable row level security; alter table examples force row level security;
     create policy t on examples using (tenant_id = current_setting('chassis.tenant_id')) with check (tenant_id = current_setting('chassis.tenant_id'))`,
  );
  db = createDb({ service: "sample", settings, password: pg.password, extensions: [ev.extension] });
}, 300_000);

afterAll(async () => {
  await Promise.all(subs.map((s) => s.stop()));
  await db?.destroy();
  await Promise.all([pg?.stop(), kafka?.stop()]);
  if (emptyService) rmSync(emptyService, { recursive: true, force: true });
  if (schemasDir) rmSync(schemasDir, { recursive: true, force: true });
}, 120_000);

describe("consumer", () => {
  it("consumer: handles one record", async () => {
    const { topic, subscriber, tenant, type } = await fresh();
    const seen: string[] = [];
    await start(subscriber, topic, { [type]: async (_trx, m) => void seen.push(m.envelope.id) });
    const envelope = makeEnvelope({ type, tenantid: tenant });
    await produce(kafka.bootstrap, topic, [{ envelope }]);
    await waitFor("the offset commit", async () => (await committed(subscriber, topic)) === 1);
    expect(seen).toEqual([envelope.id]);
    expect(await count("chassis_inbox", `subscriber = '${subscriber}'`)).toBe(1);
    expect(await count("chassis_delivery", `subscriber = '${subscriber}'`)).toBe(0);
  }, 180_000);

  it("duplicate-no-second-effect", async () => {
    const { topic, subscriber, tenant, type } = await fresh();
    let runs = 0;
    await start(subscriber, topic, { [type]: async () => void (runs += 1) });
    const envelope = makeEnvelope({ type, tenantid: tenant });
    await produce(kafka.bootstrap, topic, [{ envelope }, { envelope }]);
    await waitFor("both offsets", async () => (await committed(subscriber, topic)) === 2);
    expect(runs).toBe(1);
    expect(await count("chassis_inbox", `subscriber = '${subscriber}'`)).toBe(1);
    expect(await count("chassis_delivery", `subscriber = '${subscriber}'`)).toBe(0);
  }, 180_000);

  it("crash between database commit and offset commit", async () => {
    const { topic, subscriber, tenant, type } = await fresh();
    let runs = 0;
    const handlers = { [type]: async () => void (runs += 1) };
    const first = await start(subscriber, topic, handlers, {
      onAfterDbCommit: () => {
        throw new Error("crash after the database commit");
      },
    });
    await produce(kafka.bootstrap, topic, [{ envelope: makeEnvelope({ type, tenantid: tenant }) }]);
    await first.closed;
    expect(await count("chassis_inbox", `subscriber = '${subscriber}'`)).toBe(1);
    expect(await committed(subscriber, topic)).toBe(0);
    await start(subscriber, topic, handlers);
    await waitFor("the offset commit by the second consumer", async () => (await committed(subscriber, topic)) === 1);
    expect(runs).toBe(1);
    expect(await count("chassis_inbox", `subscriber = '${subscriber}'`)).toBe(1);
  }, 180_000);

  it("handler-publish-atomic-with-inbox", async () => {
    const { topic, subscriber, tenant, type } = await fresh();
    let attempts = 0;
    const sub = await start(
      subscriber,
      topic,
      {
        [type]: async (trx) => {
          attempts += 1;
          const r = await asEvents(trx).create(examples, { name: "from-handler" });
          await asEvents(trx).publish(r, TYPE, { name: "from-handler" });
          throw new Error("handler fails after publishing");
        },
      },
    );
    await produce(kafka.bootstrap, topic, [{ envelope: makeEnvelope({ type, tenantid: tenant }) }]);
    await waitFor("two attempts", () => attempts >= 2);
    expect(await count("chassis_inbox", `subscriber = '${subscriber}'`)).toBe(0);
    expect(await count("chassis_outbox", `ce_tenantid = '${tenant}'`)).toBe(0);
    expect(await count("examples", `tenant_id = '${tenant}'`)).toBe(0);
    await sub.stop();
  }, 180_000);

  it("handler publish commits with the inbox row", async () => {
    const { topic, subscriber, tenant, type } = await fresh();
    await start(subscriber, topic, {
      [type]: async (trx) => {
        const r = await asEvents(trx).create(examples, { name: "from-handler" });
        await asEvents(trx).publish(r, TYPE, { name: "from-handler" });
      },
    });
    const envelope = makeEnvelope({ type, tenantid: tenant });
    await produce(kafka.bootstrap, topic, [{ envelope }]);
    await waitFor("the offset commit", async () => (await committed(subscriber, topic)) === 1);
    expect(await count("chassis_inbox", `subscriber = '${subscriber}'`)).toBe(1);
    expect(await count("chassis_outbox", `ce_tenantid = '${tenant}'`)).toBe(1);
    expect(await q(`select ce_causationid from chassis_outbox where ce_tenantid = '${tenant}'`)).toBe(envelope.id);
    expect(await q(`select ce_authid from chassis_outbox where ce_tenantid = '${tenant}'`)).toBe("u-1");
  }, 180_000);

  it("failing record holds the loop", async () => {
    const { topic, subscriber, tenant, type } = await fresh();
    const first = makeEnvelope({ type, tenantid: tenant });
    const second = makeEnvelope({ type, tenantid: tenant });
    const handled: string[] = [];
    const attempts: Record<string, number> = {};
    const offsetsWhileFailing: number[] = [];
    let failures = 0;
    const sub = await start(
      subscriber,
      topic,
      {
        [type]: async (trx, m) => {
          attempts[m.envelope.id] = (attempts[m.envelope.id] ?? 0) + 1;
          if (m.envelope.id === first.id && failures < 2) {
            failures += 1;
            // a write that must roll back with the failure
            await sql`insert into chassis_inbox (subscriber, source, id) values ('wrong', 'wrong', ${randomUUID()})`.execute(trx);
            throw new Error("handler fails");
          }
          handled.push(m.envelope.id);
        },
      },
      {
        sleep: async () => {
          offsetsWhileFailing.push(await committed(subscriber, topic));
          await sleep(100);
          return true;
        },
      },
    );
    await produce(kafka.bootstrap, topic, [{ envelope: first }, { envelope: second }]);
    await waitFor("both offsets", async () => (await committed(subscriber, topic)) === 2);
    expect(handled).toEqual([first.id, second.id]);
    expect(attempts[first.id]).toBe(3);
    expect(attempts[second.id]).toBe(1);
    expect(offsetsWhileFailing.length).toBe(2);
    expect(offsetsWhileFailing.every((o) => o === 0)).toBe(true);
    expect(await count("chassis_inbox", `subscriber = 'wrong'`)).toBe(0);
    expect(await count("chassis_inbox", `subscriber = '${subscriber}'`)).toBe(2);
    await sub.stop();
  }, 180_000);

  it("message context", async () => {
    const { topic, subscriber, tenant, type } = await fresh();
    const seen: { setting: string; tenantid: string }[] = [];
    await start(subscriber, topic, {
      [type]: async (trx, m) => {
        const r = await sql<{ t: string }>`select current_setting('chassis.tenant_id') as t`.execute(trx);
        seen.push({ setting: r.rows[0]?.t ?? "", tenantid: m.envelope.tenantid });
      },
    });
    await produce(kafka.bootstrap, topic, [{ envelope: makeEnvelope({ type, tenantid: tenant }) }]);
    await waitFor("the offset commit", async () => (await committed(subscriber, topic)) === 1);
    expect(seen).toEqual([{ setting: tenant, tenantid: tenant }]);
  }, 180_000);

  it("inbox-rows-not-deleted", () => {
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/delete\s+from\s+chassis_inbox|deleteFrom\(\s*["']chassis_inbox/i.test(readFileSync(path, "utf8"))) hits.push(path);
      }
    };
    walk(join(import.meta.dirname, "..", "src"));
    expect(hits).toEqual([]);
  });

  it("no-seek-no-partition-pause", () => {
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.seek\(|pausePartition/.test(readFileSync(path, "utf8"))) hits.push(path);
      }
    };
    walk(join(import.meta.dirname, "..", "src"));
    expect(hits).toEqual([]);
  });
});
