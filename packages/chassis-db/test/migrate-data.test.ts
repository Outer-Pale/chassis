import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestPostgres } from "@outer-pale/chassis-testing";
import { SYSTEM_CONTEXT, createDb, defineAggregate, migrate, migrateData } from "../src/index.js";
import type { Db, TxExtension } from "../src/index.js";
import type { DbSettings } from "../src/settings.js";

let pg: TestPostgres;
let emptyService: string;
const dbs: Db[] = [];
const examples = defineAggregate({ type: "example", table: "examples" });

const settings = (): DbSettings => ({ host: pg.host, port: pg.port, poolMax: 2, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 });

// Stands in for the events extension: publish writes one outbox row for the result, as the system actor.
const fixturePublish: TxExtension = {
  name: "fixture-events",
  attach: (trx, ctx, state) => ({
    async publish(result: never, type: string, payload: unknown) {
      const entry = state.resultOf(result);
      const system = (ctx as unknown as Record<symbol, { service: string } | undefined>)[SYSTEM_CONTEXT];
      const tenant = (ctx as { caller: { tenant: string } }).caller.tenant;
      const [authtype, authid] = system ? ["service_account", `svc:${system.service}`] : ["person", "p"];
      await sql`
        insert into chassis_outbox (id, kind, topic, aggregatetype, aggregateid, type, payload, ce_subject, ce_dataschema, ce_tenantid, ce_aggregateversion, ce_authtype, ce_authid)
        values (${randomUUID()}, 'event', 'ev.sample.example', ${entry?.aggregate}, ${entry?.id}, ${type}, ${JSON.stringify(payload)}::jsonb, ${entry?.id}, 'x', ${tenant}, ${entry?.version}, ${authtype}, ${authid})`.execute(trx);
      state.markPublished(result);
    },
  }),
};

function open(extensions: readonly TxExtension[]): Db {
  const db = createDb({ service: "sample", settings: settings(), password: pg.password, extensions });
  dbs.push(db);
  return db;
}
const q = (sql: string): Promise<string> => pg.admin(sql, "sample");

beforeAll(async () => {
  pg = await startTestPostgres({ logical: true, services: ["sample"] });
  emptyService = mkdtempSync(join(tmpdir(), "migrate-data-"));
  mkdirSync(join(emptyService, "migrations"));
  await migrate({ service: "sample", settings: settings(), password: pg.password, serviceDir: emptyService });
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

const tenants = [randomUUID(), randomUUID()];
const seed = async (db: Db, tenant: string, n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await db.tx({ caller: { tenant } }, (trx) => trx.create(examples, { name: `old${i}` }));
};

describe("migrateData (C0023 A-7, D-11)", () => {
  it("migrate-data: version + 1 and one publish per row, as the system actor, one tenant at a time", async () => {
    const db = open([fixturePublish]);
    await seed(db, tenants[0] as string, 2);
    await seed(db, tenants[1] as string, 1);
    const seenInTx: number[] = [];
    await migrateData({
      db,
      service: "sample",
      tenants,
      aggregate: examples,
      async select(trx) {
        const rows = (await trx.selectFrom("examples" as never).selectAll().execute()) as never as { id: string; version: string }[];
        seenInTx.push(rows.length);
        return rows;
      },
      change: () => ({ name: "new" }),
      event: { type: "sample.example.migrated.v1", payload: (row) => ({ id: row.id }) },
    });
    // RLS: each tenant's transaction saw only its own rows (2 then 1).
    expect(seenInTx).toEqual([2, 1]);
    expect(await q("select count(*) from examples where version = 2 and name = 'new'")).toBe("3");
    expect(await q("select count(*) from chassis_outbox")).toBe("3");
    expect(await q("select count(*) from chassis_outbox where ce_aggregateversion = 2 and ce_authtype = 'service_account' and ce_authid = 'svc:sample'")).toBe("3");
  });

  it("migrate-data: a Db with no publish method throws before touching any row", async () => {
    const db = open([]);
    const t = randomUUID();
    await seed(db, t, 1);
    await expect(
      migrateData({ db, service: "sample", tenants: [t], aggregate: examples, select: async () => { throw new Error("select must not run"); }, change: () => ({}), event: { type: "x", payload: () => ({}) } }),
    ).rejects.toThrow(/trx\.publish/);
  });
});
