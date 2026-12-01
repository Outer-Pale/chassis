import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { sql } from "kysely";
import Type from "typebox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SYSTEM_CONTEXT, createDb, defineAggregate, migrate, migrateData } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import { startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestPostgres } from "@outer-pale/chassis-testing";
import {
  ChangeWithoutEventError,
  InvalidEventPayloadError,
  MESSAGE_CONTEXT,
  NotAResultOfThisTransactionError,
  UndeclaredEventTypeError,
  WrongAggregateError,
  defineEvent,
  events,
} from "../src/index.js";
import type { EventsTrx } from "../src/index.js";

const SCHEMA_BASE = "https://schemas.example.test";
const examples = defineAggregate({ type: "example", table: "examples" });
const payload = Type.Object({ name: Type.String(), size: Type.Optional(Type.Integer()) });
const defs = ["created", "changed", "deleted"].map((verb) =>
  defineEvent({ type: `sample.example.${verb}.v1`, aggregate: "example", kind: "state", major: 1, rev: 1, schema: payload }),
);
const ev = events({ service: "sample", schemaBase: SCHEMA_BASE, aggregates: ["example", "other"], types: defs });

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
const requestCtx = (tenant: string, extra: Record<string, unknown> = {}) => ({ caller: { tenant, sub: "u-1", client_id: "web" }, id: "req-1", ...extra });

beforeAll(async () => {
  pg = await startTestPostgres({ services: ["sample"] });
  emptyService = mkdtempSync(join(tmpdir(), "publish-"));
  mkdirSync(join(emptyService, "migrations"));
  await migrate({ service: "sample", settings: { host: pg.host, port: pg.port, poolMax: 2, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 }, password: pg.password, serviceDir: emptyService });
  await q(
    `set role sample_owner;
     create table examples (tenant_id text not null, id uuid not null default uuidv7(), version bigint not null default 1, name text not null, primary key (tenant_id, id));
     alter table examples enable row level security; alter table examples force row level security;
     create policy t on examples using (tenant_id = current_setting('chassis.tenant_id')) with check (tenant_id = current_setting('chassis.tenant_id'))`,
  );
}, 240_000);
afterAll(async () => {
  await Promise.all(dbs.map((d) => d.destroy()));
  await pg?.stop();
  if (emptyService) rmSync(emptyService, { recursive: true, force: true });
}, 60_000);

describe("trx.publish", () => {
  it("publish: one row with every column", async () => {
    const db = open();
    const tenant = randomUUID();
    const before = (await rows()).length;
    const created = await db.tx(requestCtx(tenant), async (trx) => {
      const r = await trx.create(examples, { name: "a" });
      await asEvents(trx).publish(r, "sample.example.created.v1", { name: "a" });
      return r;
    });
    const all = await rows();
    expect(all).toHaveLength(before + 1);
    const row = all.at(-1) as Record<string, unknown>;
    const id = (created.row as { id: string }).id;
    expect(row).toMatchObject({
      kind: "event",
      topic: "ev.sample.example",
      aggregatetype: "example",
      aggregateid: id,
      type: "sample.example.created.v1",
      payload: { name: "a" },
      ce_subject: id,
      ce_dataschema: `${SCHEMA_BASE}/sample/sample.example.created.v1/1.json`,
      ce_tenantid: tenant,
      ce_aggregateversion: 1,
      ce_correlationid: "req-1",
      ce_causationid: null,
      ce_traceparent: null,
      ce_authtype: "app_user",
      ce_authid: "u-1",
      ce_authclaims: '{"client_id":"web"}',
      ce_specversion: "1.0",
    });
    expect(row["id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(row["ce_time"]).toBeTruthy();
  });
});
