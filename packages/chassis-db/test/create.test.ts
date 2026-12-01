import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestPostgres } from "@outer-pale/chassis-testing";
import { AdvanceDeleteError, SecondAggregateError, VersionConflictError, advanceVersion, createDb, defineAggregate } from "../src/index.js";
import type { Db, TxExtension, TxResult, TxState } from "../src/index.js";
import type { DbSettings } from "../src/settings.js";

let pg: TestPostgres;
const dbs: Db[] = [];
let captured: TxState | undefined;

const settings = (): DbSettings => ({ host: pg.host, port: pg.port, poolMax: 2, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 });
// Exposes the transaction's state view to the test the way an events extension would hold it.
const spy: TxExtension = {
  name: "spy",
  attach: (_trx, _ctx, state) => {
    captured = state;
    return {};
  },
};
function open(): Db {
  const db = createDb({ service: "sample", settings: settings(), password: pg.password, extensions: [spy] });
  dbs.push(db);
  return db;
}
const ctx = (tenant: string) => ({ caller: { tenant } });
const examples = defineAggregate({ type: "example", table: "examples" });
const marker = (e: unknown): unknown => (e as Record<symbol, unknown>)[Symbol.for("chassis.problem")];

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

const versionOf = (db: Db, tenant: string, id: string): Promise<string | undefined> =>
  db.tx(ctx(tenant), async (trx) => ((await trx.selectFrom("examples" as never).select(["version"] as never).where("id" as never, "=", id as never).executeTakeFirst()) as { version: string } | undefined)?.version);

describe("trx.create (D-10, OQ-5)", () => {
  it("create: version 1, a uuidv7 id and the transaction's tenant", async () => {
    const db = open();
    const t = randomUUID();
    const r = await db.tx(ctx(t), (trx) => trx.create(examples, { name: "a" }));
    expect(r.version).toBe(1);
    expect(r.row["tenant_id"]).toBe(t);
    expect(String(r.row["id"])[14]).toBe("7");
    for (const key of ["version", "tenant_id"]) {
      await expect(db.tx(ctx(t), (trx) => trx.create(examples, { name: "a", [key]: "x" }))).rejects.toThrow(/cannot be set/);
    }
    const id = randomUUID();
    expect((await db.tx(ctx(t), (trx) => trx.create(examples, { id, name: "b" }))).row["id"]).toBe(id);
  });

  it("create: one aggregate per transaction unless a reason is given", async () => {
    const db = open();
    const t = randomUUID();
    const other = await db.tx(ctx(t), (trx) => trx.create(examples, { name: "o" }));
    await expect(
      db.tx(ctx(t), async (trx) => {
        await trx.create(examples, { name: "a" });
        await trx.change(examples, String(other.row["id"]), 1, () => ({ name: "x" }));
      }),
    ).rejects.toBeInstanceOf(SecondAggregateError);
    await expect(db.tx(ctx(t), async (trx) => {
      await trx.create(examples, { name: "a" });
      await trx.create(examples, { name: "b" });
    })).rejects.toBeInstanceOf(SecondAggregateError);
    await db.tx(ctx(t), async (trx) => {
      await trx.create(examples, { name: "a" });
      await trx.create(examples, { name: "b" }, { reason: "two for one" });
    });
  });

  it("results: a create then a change record versions 1 and 2, both unpublished", async () => {
    const db = open();
    const t = randomUUID();
    let seen: readonly TxResult[] = [];
    await db.tx(ctx(t), async (trx) => {
      const c = await trx.create(examples, { name: "a" });
      await trx.change(examples, String(c.row["id"]), 1, () => ({ name: "b" }));
      seen = [...(captured as TxState).results];
    });
    expect(seen.map((r) => [r.op, r.version, r.published])).toEqual([["create", 1, false], ["change", 2, false]]);
    expect(seen[0]?.aggregate).toBe("example");
  });

  it("advance: consecutive versions, and the row ends at the last one", async () => {
    const db = open();
    const t = randomUUID();
    const id = await db.tx(ctx(t), async (trx) => {
      const c = await trx.create(examples, { name: "a" });
      const changed = await trx.change(examples, String(c.row["id"]), 1, () => ({ name: "b" }));
      const next = await advanceVersion(trx, captured as TxState, changed);
      expect(changed.version).toBe(2);
      expect(next.version).toBe(3);
      const last = await advanceVersion(trx, captured as TxState, next);
      expect(last.version).toBe(4);
      expect((captured as TxState).results.map((r) => r.version)).toEqual([1, 2, 3, 4]);
      return String(c.row["id"]);
    });
    expect(await versionOf(db, t, id)).toBe("4");
  });

  it("advance: a stale result throws VersionConflictError", async () => {
    const db = open();
    const t = randomUUID();
    await expect(
      db.tx(ctx(t), async (trx) => {
        const c = await trx.create(examples, { name: "a" });
        await advanceVersion(trx, captured as TxState, c); // row now at 2, c is stale
        await advanceVersion(trx, captured as TxState, c);
      }),
    ).rejects.toBeInstanceOf(VersionConflictError);
  });

  it("advance: a delete result is refused with a 500 problem marker", async () => {
    const db = open();
    const t = randomUUID();
    const c = await db.tx(ctx(t), (trx) => trx.create(examples, { name: "a" }));
    const err = await db
      .tx(ctx(t), async (trx) => {
        const d = await trx.delete(examples, String(c.row["id"]), 1);
        await advanceVersion(trx, captured as TxState, d);
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdvanceDeleteError);
    expect(marker(err)).toMatchObject({ status: 500 });
  });

  it("session: one connection for the whole of fn, back in the pool afterwards", async () => {
    const db = open();
    const pids = await db.session(async (c) => {
      const a = (await c.query("select pg_backend_pid() as pid")).rows[0] as { pid: number };
      const b = (await c.query("select pg_backend_pid() as pid")).rows[0] as { pid: number };
      return [a.pid, b.pid];
    });
    expect(pids[0]).toBe(pids[1]);
    expect(db.pool.idleCount).toBe(1);
  });

  it("session: a throw destroys the connection instead of returning it", async () => {
    const db = open();
    await expect(db.session(async (c) => { await c.query("select 1"); throw new Error("boom"); })).rejects.toThrow("boom");
    await expect.poll(() => db.pool.totalCount).toBe(0);
    expect(db.pool.idleCount).toBe(0);
  });
});
