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
import { assertOutbox, readOutbox, startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestPostgres } from "@outer-pale/chassis-testing";
import {
  ChangeWithoutEventError,
  InvalidEventPayloadError,
  MAX_PAYLOAD_BYTES,
  PayloadTooLargeError,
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

  it("rollback-publishes-nothing", async () => {
    const db = open();
    const tenant = randomUUID();
    const before = (await rows()).length;
    await expect(
      db.tx(requestCtx(tenant), async (trx) => {
        const r = await trx.create(examples, { name: "gone" });
        await asEvents(trx).publish(r, "sample.example.created.v1", { name: "gone" });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await rows()).toHaveLength(before);
    expect(await q(`select count(*) from examples where tenant_id = '${tenant}'`)).toBe("0");
  });

  it("undeclared-type-refused-at-write", async () => {
    const db = open();
    const tenant = randomUUID();
    const before = (await rows()).length;
    await expect(
      db.tx(requestCtx(tenant), async (trx) => {
        const r = await trx.create(examples, { name: "x" });
        await asEvents(trx).publish(r, "sample.example.bogus.v1", { name: "x" });
      }),
    ).rejects.toBeInstanceOf(UndeclaredEventTypeError);
    expect(await rows()).toHaveLength(before);
    expect(await q(`select count(*) from examples where tenant_id = '${tenant}'`)).toBe("0");
  });

  it("wrong-aggregate-refused", async () => {
    const other = defineEvent({ type: "sample.other.created.v1", aggregate: "other", kind: "notification", major: 1, rev: 1, schema: payload });
    const db2 = createDb({
      service: "sample",
      settings: { host: pg.host, port: pg.port, poolMax: 2, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 },
      password: pg.password,
      extensions: [events({ service: "sample", schemaBase: SCHEMA_BASE, aggregates: ["example", "other"], types: [...defs, other] }).extension],
    });
    dbs.push(db2);
    await expect(
      db2.tx(requestCtx(randomUUID()), async (trx) => {
        const r = await trx.create(examples, { name: "x" });
        await asEvents(trx).publish(r, "sample.other.created.v1", { name: "x" });
      }),
    ).rejects.toBeInstanceOf(WrongAggregateError);
  });

  it("invalid-payload-fails-change", async () => {
    const db = open();
    const tenant = randomUUID();
    const before = (await rows()).length;
    const err = await db
      .tx(requestCtx(tenant), async (trx) => {
        const r = await trx.create(examples, { name: "x" });
        await asEvents(trx).publish(r, "sample.example.created.v1", { size: 3 });
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidEventPayloadError);
    expect((err as InvalidEventPayloadError).message).toContain("name");
    expect(await rows()).toHaveLength(before);
    expect(await q(`select count(*) from examples where tenant_id = '${tenant}'`)).toBe("0");
  });

  it("payload-too-large-refused-at-write: a payload over the limit fails the change, so the connector never meets it (03-08)", async () => {
    const db = open();
    const tenant = randomUUID();
    const before = (await rows()).length;
    const big = { name: "x".repeat(MAX_PAYLOAD_BYTES) };
    const err = await db
      .tx(requestCtx(tenant), async (trx) => {
        const r = await trx.create(examples, { name: "x" });
        await asEvents(trx).publish(r, "sample.example.created.v1", big);
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PayloadTooLargeError);
    expect((err as PayloadTooLargeError).bytes).toBe(MAX_PAYLOAD_BYTES + 11);
    expect(await rows()).toHaveLength(before);
    // At the limit is accepted.
    await db.tx(requestCtx(tenant), async (trx) => {
      const r = await trx.create(examples, { name: "x" });
      await asEvents(trx).publish(r, "sample.example.created.v1", { name: "x".repeat(MAX_PAYLOAD_BYTES - 11) });
    });
    expect(await rows()).toHaveLength(before + 1);
  });

  it("publish-requires-change-result", async () => {
    const db = open();
    await expect(
      db.tx(requestCtx(randomUUID()), async (trx) => {
        await asEvents(trx).publish({ version: 1, row: { id: randomUUID() } }, "sample.example.created.v1", { name: "x" });
      }),
    ).rejects.toBeInstanceOf(NotAResultOfThisTransactionError);
  });

  it("change-without-event-fails-commit", async () => {
    const db = open();
    const tenant = randomUUID();
    const seeded = await db.tx(requestCtx(tenant), async (trx) => {
      const r = await trx.create(examples, { name: "a" });
      await asEvents(trx).publish(r, "sample.example.created.v1", { name: "a" });
      return (r.row as { id: string }).id;
    });
    // a transaction with no change and no event commits
    await expect(db.tx(requestCtx(tenant), async (trx) => trx.selectFrom("examples" as never).selectAll().execute())).resolves.toBeDefined();
    // change, create and delete each need their event
    await expect(db.tx(requestCtx(tenant), async (trx) => { await trx.change(examples, seeded, 1, () => ({ name: "b" })); })).rejects.toBeInstanceOf(ChangeWithoutEventError);
    await expect(db.tx(requestCtx(tenant), async (trx) => { await trx.create(examples, { name: "c" }); })).rejects.toBeInstanceOf(ChangeWithoutEventError);
    await expect(db.tx(requestCtx(tenant), async (trx) => { await trx.delete(examples, seeded, 1); })).rejects.toBeInstanceOf(ChangeWithoutEventError);
    // nothing of the three was kept
    expect(await q(`select version from examples where tenant_id = '${tenant}' and id = '${seeded}'`)).toBe("1");
    expect(await q(`select count(*) from examples where tenant_id = '${tenant}'`)).toBe("1");
    // a delete with its event commits
    await db.tx(requestCtx(tenant), async (trx) => {
      const d = await trx.delete(examples, seeded, 1);
      await asEvents(trx).publish(d, "sample.example.deleted.v1", { name: "a" });
    });
    expect(await q(`select count(*) from examples where tenant_id = '${tenant}'`)).toBe("0");
  });

  it("several-events-take-consecutive-versions", async () => {
    const db = open();
    const tenant = randomUUID();
    const id = await db.tx(requestCtx(tenant), async (trx) => {
      const r = await trx.create(examples, { name: "a" });
      await asEvents(trx).publish(r, "sample.example.created.v1", { name: "a" });
      return (r.row as { id: string }).id;
    });
    const mark = (await rows()).at(-1)?.["seq"] as number;
    await db.tx(requestCtx(tenant), async (trx) => {
      const r = await trx.change(examples, id, 1, () => ({ name: "b" }));
      await asEvents(trx).publish(r, "sample.example.changed.v1", { name: "b" });
      await asEvents(trx).publish(r, "sample.example.changed.v1", { name: "b2" });
    });
    assertOutbox(await readOutbox(pg, "sample", { afterSeq: mark }), [
      { type: "sample.example.changed.v1", aggregateid: id, version: 2, payload: { name: "b" } },
      { type: "sample.example.changed.v1", aggregateid: id, version: 3, payload: { name: "b2" } },
    ]);
    expect(await q(`select version from examples where tenant_id = '${tenant}' and id = '${id}'`)).toBe("3");
  });

  it("second-writer-refused-by-unique-index", async () => {
    const db = open();
    const tenant = randomUUID();
    const id = randomUUID();
    const insert = (trx: unknown) =>
      sql`insert into chassis_outbox (id, kind, topic, aggregatetype, aggregateid, type, payload, ce_subject, ce_dataschema, ce_tenantid, ce_aggregateversion, ce_authtype, ce_authid)
          values (uuidv7(), 'event', 'ev.sample.example', 'example', ${id}, 'sample.example.created.v1', '{}'::jsonb, ${id}, 'x', ${tenant}, 1, 'app_user', 'u')`.execute(trx as never);
    let firstInserted!: () => void;
    const inserted = new Promise<void>((resolve) => { firstInserted = resolve; });
    let releaseFirst!: () => void;
    const hold = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const first = db.tx(requestCtx(tenant), async (trx) => {
      await insert(trx);
      firstInserted();
      await hold;
    });
    await inserted;
    // the second insert waits on the first's uncommitted key, then fails once it commits
    const second = db.tx(requestCtx(tenant), (trx) => insert(trx));
    const outcome = second.then(() => "committed", (e: unknown) => e as { code?: string; constraint?: string });
    await new Promise((r) => setTimeout(r, 300));
    releaseFirst();
    await first;
    const failure = await outcome;
    expect(failure).toMatchObject({ code: "23505", constraint: "chassis_outbox_version" });
    expect(await q(`select count(*) from chassis_outbox where ce_tenantid = '${tenant}'`)).toBe("1");
  });

  it("envelope-from-context", async () => {
    const db = open();
    const tenant = randomUUID();
    const publishCreated = (ctx: object) =>
      db.tx(ctx, async (trx) => {
        const r = await trx.create(examples, { name: "a" });
        await asEvents(trx).publish(r, "sample.example.created.v1", { name: "a" });
      });
    const last = async (): Promise<Record<string, unknown>> => (await rows()).at(-1) as Record<string, unknown>;

    await publishCreated(requestCtx(tenant));
    expect(await last()).toMatchObject({ ce_authtype: "app_user", ce_authid: "u-1", ce_authclaims: '{"client_id":"web"}', ce_correlationid: "req-1", ce_causationid: null });

    await publishCreated(requestCtx(tenant, { correlationId: "corr-from-token" }));
    expect(await last()).toMatchObject({ ce_correlationid: "corr-from-token" });

    const message = { id: "e-9", correlationId: "c-1", actor: { type: "service_account", id: "svc:other", claims: '{"client_id":"other"}' } };
    await publishCreated({ caller: { tenant }, [MESSAGE_CONTEXT]: message });
    expect(await last()).toMatchObject({ ce_authtype: "service_account", ce_authid: "svc:other", ce_authclaims: '{"client_id":"other"}', ce_correlationid: "c-1", ce_causationid: "e-9" });

    await publishCreated({ caller: { tenant }, [SYSTEM_CONTEXT]: { service: "sample" } });
    expect(await last()).toMatchObject({ ce_authtype: "service_account", ce_authid: "svc:sample", ce_causationid: null });

    await expect(publishCreated({ caller: { tenant } })).rejects.toThrow("no verified caller");

    // with an active span the trace is carried on the row
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    try {
      const span = trace.wrapSpanContext({ traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", traceFlags: 1 });
      await context.with(trace.setSpan(context.active(), span), () => publishCreated(requestCtx(tenant)));
      expect(await last()).toMatchObject({ ce_traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" });
    } finally {
      context.disable();
    }
  });

  it("migrate-data-publishes", async () => {
    const db = open();
    const tenant = randomUUID();
    for (const name of ["a", "b"]) {
      await db.tx(requestCtx(tenant), async (trx) => {
        const r = await trx.create(examples, { name });
        await asEvents(trx).publish(r, "sample.example.created.v1", { name });
      });
    }
    const mark = (await rows()).at(-1)?.["seq"] as number;
    await migrateData({
      db,
      service: "sample",
      tenants: [tenant],
      aggregate: examples,
      select: (trx) => trx.selectFrom("examples" as never).selectAll().execute() as never,
      change: (row) => ({ name: `${String(row["name"])}!` }),
      event: { type: "sample.example.changed.v1", payload: (row) => ({ name: `${String(row["name"])}!` }) },
    });
    const out = await readOutbox(pg, "sample", { afterSeq: mark });
    assertOutbox(out, [
      { type: "sample.example.changed.v1", version: 2 },
      { type: "sample.example.changed.v1", version: 2 },
    ]);
    expect(out.map((r) => r["ce_authid"])).toEqual(["svc:sample", "svc:sample"]);
  });
});

describe("outbox helper", () => {
  it("outbox-helper: reads in order and reports a readable diff", async () => {
    const db = open();
    const tenant = randomUUID();
    const mark = (await rows()).at(-1)?.["seq"] as number | undefined;
    const id = await db.tx(requestCtx(tenant), async (trx) => {
      const r = await trx.create(examples, { name: "h" });
      await asEvents(trx).publish(r, "sample.example.created.v1", { name: "h" });
      return (r.row as { id: string }).id;
    });
    const got = await readOutbox(pg, "sample", { afterSeq: mark ?? 0 });
    assertOutbox(got, [{ type: "sample.example.created.v1", aggregateid: id, version: 1, kind: "event", topic: "ev.sample.example" }]);
    expect(() => assertOutbox(got, [{ type: "sample.example.changed.v1", version: 2 }])).toThrow(/expected "sample.example.changed.v1", found "sample.example.created.v1"/);
    expect(() => assertOutbox(got, [])).toThrow(/expected 0 outbox rows, found 1/);
    // the query-client form gives the same rows
    const viaClient = await readOutbox({ query: async (text, values) => ({ rows: JSON.parse(await pg.admin(`select json_agg(t) from (${text.replace("$1", String(values?.[0] ?? 0))}) t`, "sample")) as unknown[] }) }, "sample", { afterSeq: mark ?? 0 });
    expect(viaClient.map((r) => r.type)).toEqual(["sample.example.created.v1"]);
  });
});
