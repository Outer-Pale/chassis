import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Type from "typebox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import { startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestPostgres } from "@outer-pale/chassis-testing";
import {
  InvalidAuditPayloadError,
  InvalidCommandPayloadError,
  UndeclaredAuditTypeError,
  UndeclaredCommandTargetError,
  events,
} from "../src/index.js";
import type { EventsTrx } from "../src/index.js";

const SCHEMA_BASE = "https://schemas.example.test";
const refused = {
  type: "sample.audit.refused.v1",
  major: 1,
  rev: 1,
  schema: { $schema: "https://json-schema.org/draft/2020-12/schema", ...JSON.parse(JSON.stringify(Type.Object({ action: Type.String(), object: Type.String() }))) },
};
const schemasDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "contracts-sink", "schemas");
const ev = events({
  service: "sample",
  schemaBase: SCHEMA_BASE,
  aggregates: ["example"],
  types: [],
  audits: [refused],
  commandTargets: { "sample-sink": { schemasDir } },
});

let pg: TestPostgres;
let emptyService: string;
const dbs: Db[] = [];
const q = (text: string): Promise<string> => pg.admin(text, "sample");
const rows = async (): Promise<Record<string, unknown>[]> =>
  JSON.parse((await q("select coalesce(json_agg(t order by seq), '[]') from chassis_outbox t")) || "[]") as Record<string, unknown>[];

function open(): Db {
  const db = createDb({
    service: "sample",
    settings: { host: pg.host, port: pg.port, poolMax: 4, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 },
    password: pg.password,
    extensions: [ev.extension],
  });
  dbs.push(db);
  return db;
}
const asEvents = (trx: unknown): EventsTrx => trx as EventsTrx;
const requestCtx = (tenant: string) => ({ caller: { tenant, sub: "u-1", client_id: "web" }, id: "req-1" });

beforeAll(async () => {
  pg = await startTestPostgres({ services: ["sample"] });
  emptyService = mkdtempSync(join(tmpdir(), "audit-command-"));
  mkdirSync(join(emptyService, "migrations"));
  await migrate({ service: "sample", settings: { host: pg.host, port: pg.port, poolMax: 2, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 }, password: pg.password, serviceDir: emptyService });
}, 240_000);
afterAll(async () => {
  await Promise.all(dbs.map((d) => d.destroy()));
  await pg?.stop();
  if (emptyService) rmSync(emptyService, { recursive: true, force: true });
}, 60_000);

describe("trx.audit", () => {
  it("audit: own topic, no version", async () => {
    const db = open();
    const tenant = randomUUID();
    const before = (await rows()).length;
    await db.tx(requestCtx(tenant), async (trx) => {
      await asEvents(trx).audit("refused", 1, { action: "read", object: "example:1" });
    });
    const all = await rows();
    expect(all).toHaveLength(before + 1);
    expect(all.at(-1)).toMatchObject({
      kind: "audit",
      topic: "audit.sample",
      aggregatetype: null,
      aggregateid: "u-1",
      type: "sample.audit.refused.v1",
      ce_subject: "u-1",
      ce_aggregateversion: null,
      ce_tenantid: tenant,
      ce_authtype: "app_user",
      ce_authid: "u-1",
      ce_dataschema: `${SCHEMA_BASE}/sample/sample.audit.refused.v1/1.json`,
      payload: { action: "read", object: "example:1" },
    });
  });

  it("audit: undeclared type refused, nothing written", async () => {
    const db = open();
    const before = (await rows()).length;
    await expect(db.tx(requestCtx(randomUUID()), (trx) => asEvents(trx).audit("other", 1, {}))).rejects.toBeInstanceOf(UndeclaredAuditTypeError);
    expect(await rows()).toHaveLength(before);
  });

  it("invalid-payload-fails-change (audit)", async () => {
    const db = open();
    const before = (await rows()).length;
    await expect(db.tx(requestCtx(randomUUID()), (trx) => asEvents(trx).audit("refused", 1, { action: 1 }))).rejects.toBeInstanceOf(InvalidAuditPayloadError);
    expect(await rows()).toHaveLength(before);
  });

  it("discard type declared and writable", async () => {
    expect(ev.declaration.audits.map((a) => a.type)).toContain("sample.audit.discard.v1");
    const discard = ev.declaration.audits.find((a) => a.type === "sample.audit.discard.v1");
    expect(discard).toMatchObject({ major: 1, rev: 1 });
    expect(discard?.schema).toMatchObject({ type: "object", required: ["subscriber", "partitionKey", "topic", "kafkaPartition", "kafkaOffset", "ceId"] });
    const db = open();
    await db.tx(requestCtx(randomUUID()), (trx) =>
      asEvents(trx).audit("discard", 1, { subscriber: "sample", partitionKey: "k", topic: "ev.sample.example", kafkaPartition: 0, kafkaOffset: 7, ceId: "abc" }),
    );
    expect((await rows()).at(-1)).toMatchObject({ kind: "audit", type: "sample.audit.discard.v1", ce_dataschema: `${SCHEMA_BASE}/sample/sample.audit.discard.v1/1.json` });
    await expect(db.tx(requestCtx(randomUUID()), (trx) => asEvents(trx).audit("discard", 1, { subscriber: "sample" }))).rejects.toBeInstanceOf(InvalidAuditPayloadError);
  });
});

describe("trx.command", () => {
  it("command: declared target only", async () => {
    const db = open();
    const tenant = randomUUID();
    const before = (await rows()).length;
    await db.tx(requestCtx(tenant), (trx) => asEvents(trx).command("sample-sink", "sample-sink.record.v1", "key-1", { name: "a" }));
    const all = await rows();
    expect(all).toHaveLength(before + 1);
    expect(all.at(-1)).toMatchObject({
      kind: "command",
      topic: "cmd.sample-sink",
      aggregatetype: null,
      aggregateid: "key-1",
      type: "sample-sink.record.v1",
      ce_subject: "key-1",
      ce_aggregateversion: null,
      ce_tenantid: tenant,
      ce_authid: "u-1",
      ce_dataschema: `${SCHEMA_BASE}/sample-sink/sample-sink.record.v1/1.json`,
      payload: { name: "a" },
    });
    expect(ev.declaration.commandTargets).toEqual(["sample-sink"]);
    const after = (await rows()).length;
    await expect(db.tx(requestCtx(tenant), (trx) => asEvents(trx).command("other", "other.record.v1", "k", { name: "a" }))).rejects.toBeInstanceOf(
      UndeclaredCommandTargetError,
    );
    expect(await rows()).toHaveLength(after);
  });

  it("invalid-payload-fails-change (command)", async () => {
    const db = open();
    const before = (await rows()).length;
    await expect(
      db.tx(requestCtx(randomUUID()), (trx) => asEvents(trx).command("sample-sink", "sample-sink.record.v1", "k", { name: 5 })),
    ).rejects.toBeInstanceOf(InvalidCommandPayloadError);
    expect(await rows()).toHaveLength(before);
  });

  it("highest revision", async () => {
    const db = open();
    await expect(
      db.tx(requestCtx(randomUUID()), (trx) => asEvents(trx).command("sample-sink", "sample-sink.note.v1", "k", { name: "a", count: "x" })),
    ).rejects.toBeInstanceOf(InvalidCommandPayloadError);
    await db.tx(requestCtx(randomUUID()), (trx) => asEvents(trx).command("sample-sink", "sample-sink.note.v1", "k", { name: "a", count: 2 }));
    expect((await rows()).at(-1)).toMatchObject({ ce_dataschema: `${SCHEMA_BASE}/sample-sink/sample-sink.note.v1/2.json` });
  });

  it("unknown command type refused", async () => {
    const db = open();
    const before = (await rows()).length;
    await expect(
      db.tx(requestCtx(randomUUID()), (trx) => asEvents(trx).command("sample-sink", "sample-sink.nope.v1", "k", { name: "a" })),
    ).rejects.toThrow(/no schema/);
    expect(await rows()).toHaveLength(before);
  });
});
