import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestPostgres } from "@outer-pale/chassis-testing";
import { NoTenantError, createDb, dbName } from "../src/index.js";
import type { Db, TxContext } from "../src/index.js";
import { DbSettings } from "../src/settings.js";

const DEADLINE = Symbol.for("chassis.deadline");

let pg: TestPostgres;
const dbs: Db[] = [];

function settings(over: Partial<DbSettings> = {}): DbSettings {
  return { host: pg.host, port: pg.port, poolMax: 1, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000, ...over };
}
function open(service: string, over: Partial<DbSettings> = {}): Db {
  const db = createDb({ service, settings: settings(over), password: pg.password });
  dbs.push(db);
  return db;
}
const ctx = (tenant: string | undefined, deadline?: number): TxContext => ({
  caller: { tenant },
  ...(deadline === undefined ? {} : { [DEADLINE]: deadline }),
});
const setting = "select current_setting('chassis.tenant_id', true) as v";

beforeAll(async () => {
  pg = await startTestPostgres({ services: ["sample", "sample-peer"] });
}, 180_000);
afterAll(async () => {
  await Promise.all(dbs.map((d) => d.destroy()));
  await pg?.stop();
}, 60_000);

const read = async (db: Db, c: TxContext): Promise<string | null> =>
  db.tx(c, async (trx) => {
    const r = await trx.selectNoFrom((eb) => eb.cast<string | null>(eb.fn("current_setting", [eb.val("chassis.tenant_id"), eb.val(true)]), "text").as("v")).executeTakeFirstOrThrow();
    return (r as { v: string | null }).v;
  });

describe("dbName", () => {
  it("replaces every dash", () => {
    expect(dbName("sample-peer")).toBe("sample_peer");
    expect(dbName("a-b-c")).toBe("a_b_c");
    expect(dbName("sample")).toBe("sample");
  });
});

describe("db.tx tenant (DB-1, tracer)", () => {
  it("sets the tenant for one transaction only; the next one on the same connection reads empty", async () => {
    const db = open("sample"); // pool of 1: the same connection is reused
    const t = randomUUID();
    expect(await read(db, ctx(t))).toBe(t);
    const next = await db.pool.query(setting);
    expect([null, ""]).toContain(next.rows[0].v);
    expect(db.pool.totalCount).toBe(1);
  });
});

describe("no tenant (DB-2)", () => {
  it.each([
    ["no caller", {} as TxContext],
    ["undefined tenant", ctx(undefined)],
    ["empty tenant", ctx("")],
  ])("refuses %s before taking a connection", async (_n, c) => {
    const db = open("sample");
    await expect(db.tx(c, async () => 1)).rejects.toBeInstanceOf(NoTenantError);
    expect(db.pool.totalCount).toBe(0);
  });
});

describe("statement timeout from the deadline (DB-1)", () => {
  it("equals the remaining budget, and is back to the default in the next transaction", async () => {
    const db = open("sample");
    const t = randomUUID();
    const inside = await db.tx(ctx(t, Date.now() + 1500), async (trx) => {
      const r = await trx.selectNoFrom((eb) => eb.cast<string>(eb.fn("current_setting", [eb.val("statement_timeout")]), "text").as("v")).executeTakeFirstOrThrow();
      return (r as { v: string }).v;
    });
    const ms = inside.endsWith("ms") ? Number(inside.slice(0, -2)) : Number(inside.replace("s", "")) * 1000;
    expect(ms).toBeGreaterThanOrEqual(1);
    expect(ms).toBeLessThanOrEqual(1500);
    const after = await db.pool.query("show statement_timeout");
    expect(after.rows[0].statement_timeout).toBe("0");
  });

  it("falls back to the configured default without a deadline", async () => {
    const db = open("sample", { defaultStatementTimeoutMs: 7000 });
    const v = await db.tx(ctx(randomUUID()), async (trx) => {
      const r = await trx.selectNoFrom((eb) => eb.cast<string>(eb.fn("current_setting", [eb.val("statement_timeout")]), "text").as("v")).executeTakeFirstOrThrow();
      return (r as { v: string }).v;
    });
    expect(v).toBe("7s");
  });

  it("cancels a statement that outlives the budget", async () => {
    const db = open("sample");
    await expect(
      db.tx(ctx(randomUUID(), Date.now() + 200), async (trx) => {
        await sql`select pg_sleep(1)`.execute(trx);
      }),
    ).rejects.toThrow(/statement timeout/);
  });
});

describe("pool settings (DB-4)", () => {
  it("connects as <db>_app with application_name, the idle timeout, and never exceeds the maximum", async () => {
    const db = open("sample", { poolMax: 2, idleInTransactionTimeoutMs: 12345 });
    await Promise.all([1, 2, 3, 4].map(() => db.tx(ctx(randomUUID()), async (trx) => { await sql`select pg_sleep(0.2)`.execute(trx); })));
    expect(db.pool.totalCount).toBeLessThanOrEqual(2);
    const rows = await pg.admin("select usename || '|' || application_name from pg_stat_activity where datname = 'sample' and application_name = 'sample'");
    expect(rows.split("\n").every((l) => l === "sample_app|sample")).toBe(true);
    expect(rows.length).toBeGreaterThan(0);
    const idle = await db.pool.query("show idle_in_transaction_session_timeout");
    expect(idle.rows[0].idle_in_transaction_session_timeout).toBe("12345ms");
  });

  it("does not run as a role that bypasses row-level security", async () => {
    const r = await pg.admin("select rolbypassrls::text || rolsuper::text from pg_roles where rolname = 'sample_app'");
    expect(r).toBe("falsefalse");
  });
});

describe("100 interleaved tenants on a pool of 2 (TN-4)", () => {
  it("never reads another tenant's setting or rows", async () => {
    await pg.admin("create table items (tenant_id text not null, n int not null); alter table items enable row level security; alter table items force row level security; create policy t on items using (tenant_id = current_setting('chassis.tenant_id')) with check (tenant_id = current_setting('chassis.tenant_id')); grant select, insert, update, delete on items to sample_app", "sample");
    const db = open("sample", { poolMax: 2 });
    const a = randomUUID();
    const b = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) => {
        const tenant = i % 2 === 0 ? a : b;
        return db.tx(ctx(tenant), async (trx) => {
          await new Promise((r) => setTimeout(r, Math.random() * 5));
          await trx.insertInto("items" as never).values({ tenant_id: tenant, n: i } as never).execute();
          await new Promise((r) => setTimeout(r, Math.random() * 5));
          const seen = await trx.selectFrom("items" as never).select(["tenant_id"] as never).execute();
          const set = (await trx.selectNoFrom((eb) => eb.cast<string>(eb.fn("current_setting", [eb.val("chassis.tenant_id")]), "text").as("v")).executeTakeFirstOrThrow()) as { v: string };
          return { tenant, set: set.v, rows: (seen as { tenant_id: string }[]).map((r) => r.tenant_id) };
        });
      }),
    );
    for (const r of results) {
      expect(r.set).toBe(r.tenant);
      expect(r.rows.length).toBeGreaterThan(0);
      expect(r.rows.every((t) => t === r.tenant)).toBe(true);
    }
    expect(db.pool.totalCount).toBeLessThanOrEqual(2);
  });
});

describe("sample-peer (PG-2)", () => {
  it("db.tx works against sample_peer as sample_peer_app", async () => {
    const db = open("sample-peer");
    const t = randomUUID();
    expect(await read(db, ctx(t))).toBe(t);
    const who = await db.pool.query("select current_user, current_database()");
    expect(who.rows[0]).toEqual({ current_user: "sample_peer_app", current_database: "sample_peer" });
  });
});

describe("trx.afterCommit (ID-7 mechanics)", () => {
  it("runs once after commit and before db.tx resolves", async () => {
    const db = open("sample");
    const order: string[] = [];
    const r = await db.tx(ctx(randomUUID()), async (trx) => {
      trx.afterCommit(() => {
        order.push("after");
      });
      order.push("body");
      return "done";
    });
    order.push("resolved");
    expect(r).toBe("done");
    expect(order).toEqual(["body", "after", "resolved"]);
  });

  it("runs after the commit is visible to another connection", async () => {
    const db = open("sample");
    const t = randomUUID();
    await pg.admin("create table if not exists after_probe (tenant_id text not null, n int not null); grant select, insert on after_probe to sample_app", "sample");
    let seen = "";
    await db.tx(ctx(t), async (trx) => {
      await trx.insertInto("after_probe" as never).values({ tenant_id: t, n: 1 } as never).execute();
      trx.afterCommit(async () => {
        seen = await pg.admin(`select count(*) from after_probe where tenant_id = '${t}'`, "sample");
      });
    });
    expect(seen).toBe("1");
  });

  it("never runs when the transaction rolls back", async () => {
    const db = open("sample");
    let ran = false;
    await expect(
      db.tx(ctx(randomUUID()), async (trx) => {
        trx.afterCommit(() => {
          ran = true;
        });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(ran).toBe(false);
  });
});
