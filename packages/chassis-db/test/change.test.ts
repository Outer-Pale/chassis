import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestPostgres } from "@outer-pale/chassis-testing";
import { NotFoundError, SecondAggregateError, VersionConflictError, createDb, defineAggregate } from "../src/index.js";
import type { Db, TxContext } from "../src/index.js";
import type { DbSettings } from "../src/settings.js";

const PROBLEM = Symbol.for("chassis.problem");

let pg: TestPostgres;
const dbs: Db[] = [];

const settings = (): DbSettings => ({ host: pg.host, port: pg.port, poolMax: 2, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 });
function open(): Db {
  const db = createDb({ service: "sample", settings: settings(), password: pg.password });
  dbs.push(db);
  return db;
}
const ctx = (tenant: string): TxContext => ({ caller: { tenant } });

const examples = defineAggregate({ type: "example", table: "examples" });
const bins = defineAggregate({ type: "bin", table: "bins" });
const plains = defineAggregate({ type: "plain", table: "plains" });

const table = (name: string): string =>
  `create table ${name} (tenant_id text not null, id uuid not null default uuidv7(), version bigint not null default 1, name text not null, primary key (tenant_id, id));
   alter table ${name} enable row level security; alter table ${name} force row level security;
   create policy t on ${name} using (tenant_id = current_setting('chassis.tenant_id')) with check (tenant_id = current_setting('chassis.tenant_id'))`;

beforeAll(async () => {
  pg = await startTestPostgres({ services: ["sample"] });
  // Created as the owner, so the default privileges give sample_app its DML.
  await pg.admin(`set role sample_owner; ${table("examples")}; ${table("bins")}`, "sample");
  // No row-level security: only the statements' own tenant predicate keeps a tenant to its rows (M37, S02).
  await pg.admin(
    "set role sample_owner; create table plains (tenant_id text not null, id uuid not null default uuidv7(), version bigint not null default 1, name text not null, primary key (tenant_id, id))",
    "sample",
  );
}, 180_000);
afterAll(async () => {
  await Promise.all(dbs.map((d) => d.destroy()));
  await pg?.stop();
}, 60_000);

async function insert(db: Db, tenant: string, name = "a", agg = "examples"): Promise<string> {
  return db.tx(ctx(tenant), async (trx) => {
    const r = await trx.insertInto(agg as never).values({ tenant_id: tenant, name } as never).returning(["id"] as never).executeTakeFirstOrThrow();
    return (r as { id: string }).id;
  });
}
async function rowOf(db: Db, tenant: string, id: string, agg = "examples"): Promise<{ version: string; name: string } | undefined> {
  return db.tx(ctx(tenant), async (trx) => (await trx.selectFrom(agg as never).selectAll().where("id" as never, "=", id as never).executeTakeFirst()) as { version: string; name: string } | undefined);
}
const marker = (e: unknown): unknown => (e as Record<symbol, unknown>)[PROBLEM];

describe("tenant predicate on a table without RLS (M37, S02)", () => {
  it("trx.change and trx.delete in tenant A do not touch tenant B's row with the same id", async () => {
    const db = open();
    const [a, b] = [randomUUID(), randomUUID()];
    const id = await insert(db, b, "b-row", "plains");
    await expect(db.tx(ctx(a), (trx) => trx.change(plains, id, 1, () => ({ name: "hijacked" })))).rejects.toBeInstanceOf(NotFoundError);
    await expect(db.tx(ctx(a), (trx) => trx.delete(plains, id, 1))).rejects.toBeInstanceOf(NotFoundError);
    expect(await rowOf(db, b, id, "plains")).toMatchObject({ version: "1", name: "b-row" });
  });
});

describe("trx.change (AG-1, AG-2, tracer)", () => {
  it("moves a row at version 1 to version 2 in one statement", async () => {
    const db = open();
    const t = randomUUID();
    const id = await insert(db, t);
    const r = await db.tx(ctx(t), (trx) => trx.change(examples, id, 1, () => ({ name: "b" })));
    expect(r.version).toBe(2);
    expect(r.row["name"]).toBe("b");
    expect(await rowOf(db, t, id)).toMatchObject({ version: "2", name: "b" });
  });

  it("refuses to set version, id or tenant_id", async () => {
    const db = open();
    const t = randomUUID();
    const id = await insert(db, t);
    for (const key of ["version", "id", "tenant_id"]) {
      await expect(db.tx(ctx(t), (trx) => trx.change(examples, id, 1, () => ({ [key]: "x" })))).rejects.toThrow(/cannot be set/);
    }
    expect(await rowOf(db, t, id)).toMatchObject({ version: "1", name: "a" });
  });

  it("gives a new row version 1 and a version 7 uuid id (DB-5)", async () => {
    const db = open();
    const t = randomUUID();
    const id = await insert(db, t);
    expect(id[14]).toBe("7");
    expect((await rowOf(db, t, id))?.version).toBe("1");
  });

  it("throws a 412 problem at a stale version and leaves the row alone", async () => {
    const db = open();
    const t = randomUUID();
    const id = await insert(db, t);
    await db.tx(ctx(t), (trx) => trx.change(examples, id, 1, () => ({ name: "b" })));
    const err = await db.tx(ctx(t), (trx) => trx.change(examples, id, 1, () => ({ name: "c" }))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VersionConflictError);
    expect(marker(err)).toEqual({ status: 412, code: "precondition-failed", retryable: true });
    expect(await rowOf(db, t, id)).toMatchObject({ version: "2", name: "b" });
  });
});

describe("concurrent changes (AG-2, T-03-28)", () => {
  it("lets exactly one of two connections at version 1 win; the other gets a retryable 412", async () => {
    const a = open();
    const b = open();
    const t = randomUUID();
    const id = await insert(a, t);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let firstDone!: () => void;
    const firstUpdated = new Promise<void>((r) => (firstDone = r));

    const first = a.tx(ctx(t), async (trx) => {
      const r = await trx.change(examples, id, 1, () => ({ name: "first" }));
      firstDone();
      await gate; // hold the row lock until the second update is waiting on it
      return r;
    });
    await firstUpdated;
    const second = b.tx(ctx(t), (trx) => trx.change(examples, id, 1, () => ({ name: "second" })));
    // Barrier: wait until the second statement is blocked on the first's row lock.
    for (let i = 0; i < 100; i++) {
      const waiting = await pg.admin("select count(*) from pg_stat_activity where datname = 'sample' and wait_event_type = 'Lock'");
      if (waiting === "1") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    release();
    const [one, two] = await Promise.allSettled([first, second]);
    expect(one.status).toBe("fulfilled");
    expect(two.status).toBe("rejected");
    expect((one as PromiseFulfilledResult<{ version: number }>).value.version).toBe(2);
    const reason = (two as PromiseRejectedResult).reason as unknown;
    expect(reason).toBeInstanceOf(VersionConflictError);
    expect(marker(reason)).toEqual({ status: 412, code: "precondition-failed", retryable: true });
    expect(await rowOf(a, t, id)).toMatchObject({ version: "2", name: "first" });
  });
});

describe("another tenant's row (TN-3, T-03-29)", () => {
  it("is a 404 problem, never a 412, and the row is unchanged", async () => {
    const db = open();
    const ta = randomUUID();
    const tb = randomUUID();
    const id = await insert(db, ta);
    const err = await db.tx(ctx(tb), (trx) => trx.change(examples, id, 1, () => ({ name: "x" }))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(marker(err)).toEqual({ status: 404, code: "not-found" });
    const del = await db.tx(ctx(tb), (trx) => trx.delete(examples, id, 1)).catch((e: unknown) => e);
    expect(del).toBeInstanceOf(NotFoundError);
    expect(await rowOf(db, ta, id)).toMatchObject({ version: "1", name: "a" });
  });

  it("is a 404 for an id that does not exist", async () => {
    const db = open();
    await expect(db.tx(ctx(randomUUID()), (trx) => trx.change(examples, randomUUID(), 1, () => ({ name: "x" })))).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("trx.delete (AG-3)", () => {
  it("deletes at the current version and reports version + 1", async () => {
    const db = open();
    const t = randomUUID();
    const id = await insert(db, t);
    await db.tx(ctx(t), (trx) => trx.change(examples, id, 1, () => ({ name: "b" })));
    const r = await db.tx(ctx(t), (trx) => trx.delete(examples, id, 2));
    expect(r).toEqual({ version: 3 });
    expect(await rowOf(db, t, id)).toBeUndefined();
  });

  it("rejects a stale version with 412 and keeps the row", async () => {
    const db = open();
    const t = randomUUID();
    const id = await insert(db, t);
    const err = await db.tx(ctx(t), (trx) => trx.delete(examples, id, 5)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VersionConflictError);
    expect(await rowOf(db, t, id)).toMatchObject({ version: "1" });
  });
});

describe("one aggregate per transaction (AG-4, D-17)", () => {
  it("refuses a second aggregate without a reason, naming both", async () => {
    const db = open();
    const t = randomUUID();
    const a = await insert(db, t);
    const b = await insert(db, t, "bin", "bins");
    const err = await db
      .tx(ctx(t), async (trx) => {
        await trx.change(examples, a, 1, () => ({ name: "x" }));
        await trx.change(bins, b, 1, () => ({ name: "y" }));
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SecondAggregateError);
    expect((err as Error).message).toContain(a);
    expect((err as Error).message).toContain(b);
    expect(await rowOf(db, t, a)).toMatchObject({ version: "1", name: "a" });
  });

  it("allows it with a reason, and refuses an empty reason", async () => {
    const db = open();
    const t = randomUUID();
    const a = await insert(db, t);
    const b = await insert(db, t, "bin", "bins");
    await db.tx(ctx(t), async (trx) => {
      await trx.change(examples, a, 1, () => ({ name: "x" }));
      await trx.change(bins, b, 1, () => ({ name: "y" }), { reason: "move stock between two bins" });
    });
    expect(await rowOf(db, t, a)).toMatchObject({ version: "2", name: "x" });
    expect(await rowOf(db, t, b, "bins")).toMatchObject({ version: "2", name: "y" });
    await expect(
      db.tx(ctx(t), async (trx) => {
        await trx.change(examples, a, 2, () => ({ name: "z" }));
        await trx.change(bins, b, 2, () => ({ name: "z" }), { reason: "  " });
      }),
    ).rejects.toThrow(/reason must not be empty/);
  });

  it("allows the same aggregate and id twice", async () => {
    const db = open();
    const t = randomUUID();
    const a = await insert(db, t);
    const r = await db.tx(ctx(t), async (trx) => {
      await trx.change(examples, a, 1, () => ({ name: "x" }));
      return trx.change(examples, a, 2, () => ({ name: "y" }));
    });
    expect(r.version).toBe(3);
  });
});

describe("no event rule yet (D-15)", () => {
  it("commits a transaction that changes an aggregate and publishes nothing", async () => {
    const db = open();
    const t = randomUUID();
    const id = await insert(db, t);
    await db.tx(ctx(t), (trx) => trx.change(examples, id, 1, () => ({ name: "b" })));
    expect((await rowOf(db, t, id))?.version).toBe("2");
  });
});
