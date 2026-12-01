import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestPostgres } from "@outer-pale/chassis-testing";
import { createDb, defineAggregate } from "../src/index.js";
import type { Db, TxContext, TxExtension } from "../src/index.js";
import type { DbSettings } from "../src/settings.js";

let pg: TestPostgres;
const dbs: Db[] = [];

const settings = (): DbSettings => ({ host: pg.host, port: pg.port, poolMax: 2, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 });
function open(extensions: readonly TxExtension[]): Db {
  const db = createDb({ service: "sample", settings: settings(), password: pg.password, extensions });
  dbs.push(db);
  return db;
}
const ctx = (tenant: string): TxContext => ({ caller: { tenant } });
const examples = defineAggregate({ type: "example", table: "examples" });

// Refuses to commit while any result has no event, as the events extension's A-6 check will.
const strict: TxExtension = {
  name: "strict",
  attach: (_trx, _ctx, state) => ({
    ping: () => "pong",
    mark: (result: never) => state.markPublished(result),
  }),
  async beforeCommit(_trx, _ctx, state) {
    if (state.results.some((r) => !r.published)) throw new Error("strict: a change has no event");
  },
};

beforeAll(async () => {
  pg = await startTestPostgres({ services: ["sample"] });
  await pg.admin(
    `set role sample_owner;
     create table examples (tenant_id text not null, id uuid not null default uuidv7(), version bigint not null default 1, name text not null, primary key (tenant_id, id));
     alter table examples enable row level security; alter table examples force row level security;
     create policy t on examples using (tenant_id = current_setting('chassis.tenant_id')) with check (tenant_id = current_setting('chassis.tenant_id'))`,
    "sample",
  );
}, 180_000);
afterAll(async () => {
  await Promise.all(dbs.map((d) => d.destroy()));
  await pg?.stop();
}, 60_000);

async function seed(db: Db, tenant: string): Promise<string> {
  return db.tx(ctx(tenant), async (trx) => {
    const r = await trx.insertInto("examples" as never).values({ tenant_id: tenant, name: "a" } as never).returning(["id"] as never).executeTakeFirstOrThrow();
    return (r as { id: string }).id;
  });
}
const versionOf = (db: Db, tenant: string, id: string): Promise<string> =>
  db.tx(ctx(tenant), async (trx) => ((await trx.selectFrom("examples" as never).select(["version"] as never).where("id" as never, "=", id as never).executeTakeFirstOrThrow()) as { version: string }).version);

describe("extensions on db.tx (D-07)", () => {
  it("extensions: beforeCommit refuses and rolls back", async () => {
    const db = open([strict]);
    const t = randomUUID();
    const id = await seed(db, t); // the seed has no result, so it commits
    await expect(db.tx(ctx(t), async (trx) => { await trx.change(examples, id, 1, () => ({ name: "b" })); })).rejects.toThrow("strict: a change has no event");
    expect(await versionOf(db, t, id)).toBe("1");
  });

  it("extensions: attach adds methods to every transaction, and a marked result commits", async () => {
    const db = open([strict]);
    const t = randomUUID();
    const id = await seed(db, t);
    const out = await db.tx(ctx(t), async (trx) => {
      const ext = trx as unknown as { ping(): string; mark(r: unknown): void };
      const r = await trx.change(examples, id, 1, () => ({ name: "b" }));
      ext.mark(r);
      return ext.ping();
    });
    expect(out).toBe("pong");
    expect(await versionOf(db, t, id)).toBe("2");
  });

  it("extensions: a method name already taken is refused, naming both", async () => {
    const clash: TxExtension = { name: "clash", attach: () => ({ change: () => 0 }) };
    await expect(open([clash]).tx(ctx(randomUUID()), async () => 1)).rejects.toThrow(/extension clash cannot add trx\.change: it already belongs to chassis-db/);
    const twin: TxExtension = { name: "twin", attach: () => ({ ping: () => "x" }) };
    await expect(open([strict, twin]).tx(ctx(randomUUID()), async () => 1)).rejects.toThrow(/extension twin cannot add trx\.ping: it already belongs to strict/);
    const kysely: TxExtension = { name: "k", attach: () => ({ selectFrom: () => 0 }) };
    await expect(open([kysely]).tx(ctx(randomUUID()), async () => 1)).rejects.toThrow(/already belongs to the Kysely transaction/);
  });

  it("extensions: beforeCommit runs after the request's own hook", async () => {
    const order: string[] = [];
    const ext: TxExtension = { name: "order", attach: () => ({}), beforeCommit: async () => void order.push("ext") };
    const c = Object.assign(ctx(randomUUID()), { [Symbol.for("chassis.tx.hooks")]: { after: () => void order.push("hook") } });
    await open([ext]).tx(c, async () => 1);
    expect(order).toEqual(["hook", "ext"]);
  });
});
