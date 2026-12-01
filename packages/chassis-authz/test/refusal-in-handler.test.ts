import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Producer } from "@platformatic/kafka";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOutbound } from "@outer-pale/chassis-core";
import type { ChassisLogger, Outbound, OutboundSettingsType } from "@outer-pale/chassis-core";
import { createDb, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import { EVENT_CODES, buildHeaders, events, messageContext, subscribe, toKafkaHeaders } from "@outer-pale/chassis-events";
import type { Envelope, Handler, Subscription } from "@outer-pale/chassis-events";
import { startFakeOpenFga, startTestKafka, startTestPostgres } from "@outer-pale/chassis-testing";
import type { FakeOpenFga, TestKafka, TestPostgres } from "@outer-pale/chassis-testing";
import { authz } from "../src/index.js";
import type { Authz } from "../src/index.js";
import { KEY, MODEL, MODULE, RELATIONS, STORE } from "./rig.js";

const TOPIC = "ev.sample.example";
const TYPE = "sample.example.created.v1";
const SUBSCRIBER = "sample.refusals";
const PERSON = "44444444-4444-4444-8444-444444444444";
const SCHEMA = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", required: ["name"], properties: { name: { type: "string" } } };
const target = { breaker: { threshold: 0.5, windowMs: 10_000, minimumRps: 2, halfOpenAfterMs: 5_000 }, bulkhead: 32, retries: 0 };
const outboundSettings: OutboundSettingsType = { default: target, openfga: target, permissions: target, edgeAuth: target };

let pg: TestPostgres;
let kafka: TestKafka;
let fake: FakeOpenFga;
let outbound: Outbound;
let emptyService: string;
let schemasDir: string;
let db: Db;
let az: Authz;
let sub: Subscription | undefined;
const tenant = randomUUID();
const recordId = randomUUID();
const reports: Record<string, unknown>[] = [];
const logs: { message: string; fields: Record<string, unknown> }[] = [];

const q = (text: string): Promise<string> => pg.admin(text, "sample");
const count = async (table: string, where: string): Promise<number> => Number(await q(`select count(*) from ${table} where ${where}`));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(what: string, check: () => Promise<boolean>, timeoutMs = 90_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A transaction-mode handler that asks for `can_read` on an object the person has no tuple for. */
const handle: Handler = async (_trx, message) => {
  await az.require(messageContext(message.envelope), "can_read", { type: "sample_example", id: "9", tenant: message.envelope.tenantid });
};

beforeAll(async () => {
  [pg, kafka, fake] = await Promise.all([
    startTestPostgres({ services: ["sample"] }),
    startTestKafka(),
    startFakeOpenFga({ storeId: STORE, modelId: MODEL, presharedKey: KEY }),
  ]);
  emptyService = mkdtempSync(join(tmpdir(), "refusal-handler-"));
  schemasDir = mkdtempSync(join(tmpdir(), "refusal-handler-schemas-"));
  mkdirSync(join(emptyService, "migrations"));
  mkdirSync(join(schemasDir, TYPE));
  writeFileSync(join(schemasDir, TYPE, "1.json"), JSON.stringify(SCHEMA));
  const settings = { host: pg.host, port: pg.port, poolMax: 4, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir: emptyService });
  outbound = createOutbound({ targets: { openfga: { url: fake.url } }, settings: outboundSettings, report: () => {} });
  az = authz({ service: "sample", outbound, settings: { url: fake.url, storeId: STORE, modelId: MODEL }, key: KEY, relations: RELATIONS, model: "src/authz/model.fga", modelSource: MODULE });
  const ev = events({ service: "sample", schemaBase: "https://schemas.example.test", aggregates: ["example"], types: [], ...az.eventsOptions });
  db = createDb({ service: "sample", settings, password: pg.password, extensions: [ev.extension] });
  az.useDb(db);

  await kafka.createTopic(TOPIC, 1);
  sub = subscribe({
    db,
    subscriber: SUBSCRIBER,
    topics: [TOPIC],
    handlers: [{ topic: TOPIC, type: TYPE, schemas: schemasDir, handle }],
    kafka: { brokers: [kafka.bootstrap] },
    retryDelayMs: 50,
    // No real timers: nothing should be parked, and a parked key must not be retried behind the test's back.
    retries: { clock: { setTimer: () => () => {} } },
    reportLogger: { error: (fields: Record<string, unknown>) => void reports.push(fields) } as unknown as ChassisLogger,
    logger: {
      warn: (message, fields = {}) => void logs.push({ message, fields }),
      error: (message, fields = {}) => void logs.push({ message, fields }),
    },
  });
  await sub.start();

  const envelope: Envelope = {
    id: recordId,
    source: "sample",
    specversion: "1.0",
    subject: "K-1",
    time: new Date().toISOString(),
    dataschema: `https://schemas.example.test/sample/${TYPE}/1.json`,
    aggregateversion: 1,
    tenantid: tenant,
    type: TYPE,
    correlationid: "corr-refusal",
    authtype: "app_user",
    authid: PERSON,
    authclaims: "{}",
  };
  const producer = new Producer({ clientId: "refusal-test", bootstrapBrokers: [kafka.bootstrap] });
  try {
    await producer.send({ messages: [{ topic: TOPIC, key: Buffer.from(envelope.subject), value: Buffer.from(JSON.stringify({ name: "n" })), headers: toKafkaHeaders(buildHeaders(envelope)) }] });
  } finally {
    await producer.close();
  }
  await waitFor("the refused record to be recorded as handled", async () => (await count("chassis_inbox", `subscriber = '${SUBSCRIBER}'`)) === 1);
}, 300_000);

afterAll(async () => {
  await sub?.stop();
  await outbound?.close();
  await db?.destroy();
  await Promise.all([pg?.stop(), kafka?.stop(), fake?.stop()]);
  if (emptyService) rmSync(emptyService, { recursive: true, force: true });
  if (schemasDir) rmSync(schemasDir, { recursive: true, force: true });
}, 120_000);

describe("refusal in a message handler", () => {
  it("handler-refusal-final: nothing parked, one inbox row", async () => {
    expect(await count("chassis_parked", `subscriber = '${SUBSCRIBER}'`)).toBe(0);
    expect(await count("chassis_inbox", `subscriber = '${SUBSCRIBER}'`)).toBe(1);
    expect(logs.some((l) => l.fields["code"] === EVENT_CODES.finalRefusal)).toBe(true);
  });

  it("handler-refusal-audited: one refusal audit row with the record's actor", async () => {
    const rows = JSON.parse(
      (await q("select coalesce(json_agg(t order by seq), '[]') from chassis_outbox t where type = 'sample.audit.refusal.v1'")) || "[]",
    ) as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "audit",
      topic: "audit.sample",
      payload: { action: "can_read", object: "sample_example:9", reason: "denied" },
      ce_tenantid: tenant,
      ce_authtype: "app_user",
      ce_authid: PERSON,
      ce_causationid: recordId,
      ce_correlationid: "corr-refusal",
    });
  });

  it("handler-refusal-not-reported: the reporter is not called", () => {
    expect(reports).toHaveLength(0);
  });
});
