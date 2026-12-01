import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestPostgres } from "@outer-pale/chassis-testing";
import { MigrationDivergedError, migrate } from "../src/index.js";
import { statementCount } from "../src/migrate/sql-loader.js";
import { DbSettings } from "../src/settings.js";

const fx = (p: string): string => fileURLToPath(new URL(`./fixtures/migrations/${p}`, import.meta.url));

let db: TestPostgres;

beforeAll(async () => {
  db = await startTestPostgres({ services: ["sample", "sample-peer", "ahead", "diverged", "behind", "timeouts", "notx", "notx2"] });
}, 180_000);
afterAll(async () => {
  await db?.stop();
}, 60_000);

function settings(): DbSettings {
  return { host: db.host, port: db.port, poolMax: 1, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
}
const run = (service: string, serviceDir: string) => migrate({ service, settings: settings(), password: db.password, serviceDir });

/** Run SQL as the service's `_app` role and return rows; rejects with Postgres's error. */
async function asApp<T = Record<string, unknown>>(service: string, sql: string): Promise<T[]> {
  const s = db.services[service]!;
  const c = new pg.Client({ host: db.host, port: db.port, database: s.database, user: s.app, password: db.password });
  await c.connect();
  try {
    return (await c.query(sql)).rows as T[];
  } finally {
    await c.end();
  }
}
const count = async (service: string, table: string): Promise<number> =>
  Number(await db.admin(`select count(*) from ${table}`, db.services[service]!.database));

describe("chassis migrate: two tracks (MG-1, tracer)", () => {
  it("applies the chassis track, then the service track, as the owner", async () => {
    const r = await run("sample", fx("tracer"));
    expect(r.applied).toEqual({ chassis: ["0001_idempotency", "0002_events"], service: ["0001_examples"] });
    const out = await db.admin(
      `select (select max(run_on) from chassis_migrations) <= (select min(run_on) from pgmigrations)`,
      "sample",
    );
    expect(out).toBe("t");
    expect(await db.admin("select tableowner from pg_tables where tablename = 'chassis_idempotency'", "sample")).toBe("sample_owner");
  });

  it("works for a hyphenated service against its underscored database (PG-2)", async () => {
    const r = await run("sample-peer", fx("tracer"));
    expect(r.applied.service).toEqual(["0001_examples"]);
    expect(await db.admin("select count(*) from chassis_migrations", "sample_peer")).toBe("2");
    expect(await db.admin("select current_user", "sample_peer")).toBeTruthy();
  });
});

describe("tracking tables (MG-2)", () => {
  it("lets the app role read but not write them, and a second run applies nothing", async () => {
    for (const table of ["chassis_migrations", "pgmigrations"]) {
      expect(await asApp("sample", `select count(*)::int as n from ${table}`)).toEqual([{ n: expect.any(Number) }]);
      await expect(asApp("sample", `insert into ${table} (name, run_on) values ('x', now())`)).rejects.toThrow(/permission denied/);
      await expect(asApp("sample", `delete from ${table}`)).rejects.toThrow(/permission denied/);
      await expect(asApp("sample", `truncate ${table}`)).rejects.toThrow(/permission denied/);
    }
    const again = await run("sample", fx("tracer"));
    expect(again.applied).toEqual({ chassis: [], service: [] });
    await expect(asApp("sample", "insert into pgmigrations (name, run_on) values ('x', now())")).rejects.toThrow(/permission denied/);
  });
});

describe("history (MG-3)", () => {
  it("ahead: the database has more files than the code; succeeds and changes nothing", async () => {
    await run("ahead", fx("ahead/old"));
    expect(await count("ahead", "pgmigrations")).toBe(3);
    const r = await run("ahead", fx("ahead/new"));
    expect(r.applied.service).toEqual([]);
    expect(await count("ahead", "pgmigrations")).toBe(3);
  });

  it("diverged: an earlier file was never run; throws and changes nothing", async () => {
    await run("diverged", fx("diverged/old"));
    expect(await count("diverged", "pgmigrations")).toBe(2);
    const err = await run("diverged", fx("diverged/new")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MigrationDivergedError);
    expect((err as MigrationDivergedError).track).toBe("service");
    expect(await count("diverged", "pgmigrations")).toBe(2);
    expect(await db.admin("select to_regclass('b_t') is null", "diverged")).toBe("t");
  });

  it("behind: the code has files the database has not run; applies the missing ones", async () => {
    await run("behind", fx("behind/old"));
    const r = await run("behind", fx("behind/new"));
    expect(r.applied.service).toEqual(["0002_b"]);
    expect(await count("behind", "pgmigrations")).toBe(2);
  });
});

describe("timeouts and no-transaction files (MG-4)", () => {
  it("runs each transactional file with lock_timeout 5s and a non-zero statement_timeout", async () => {
    await run("timeouts", fx("timeouts"));
    const rows = await asApp<{ name: string; value: string }>("timeouts", "select name, value from recorded order by name");
    expect(rows).toEqual([
      { name: "lock_timeout", value: "5s" },
      { name: "statement_timeout", value: "1min" },
    ]);
  });

  it("runs a -- chassis:no-transaction file alone, so create index concurrently works", async () => {
    await run("notx", fx("no-tx"));
    expect(await db.admin("select indexdef from pg_indexes where indexname = 't_id_idx'", "notx")).toContain("(id)");
    expect(await count("notx", "pgmigrations")).toBe(2);
  });

  it("refuses a no-transaction file with two statements before running anything", async () => {
    await expect(run("notx2", fx("no-tx-two-statements"))).rejects.toThrow(/exactly one statement/);
    expect(await db.admin("select to_regclass('t') is null", "notx2")).toBe("t");
    expect(await count("notx2", "pgmigrations")).toBe(0);
  });

  it("counts statements outside comments, strings and dollar quotes", () => {
    expect(statementCount("-- a; b\ncreate index x on t (a);")).toBe(1);
    expect(statementCount("select ';' ; select \"a;b\"")).toBe(2);
    expect(statementCount("do $f$ begin perform 1; perform 2; end $f$;")).toBe(1);
    expect(statementCount("/* a; b */ select 1;;")).toBe(1);
    expect(statementCount("-- only a comment")).toBe(0);
  });
});

describe("chassis_idempotency (ID-1)", () => {
  it("has the ten columns of design checkpoint 4.5 and the five-column primary key, in order", async () => {
    const cols = await db.admin(
      `select string_agg(column_name || ' ' || data_type || ' ' || is_nullable, ', ' order by ordinal_position)
         from information_schema.columns where table_name = 'chassis_idempotency'`,
      "sample",
    );
    expect(cols).toBe(
      [
        "tenant_id text NO", "caller_sub text NO", "client_id text NO", "route text NO", "key text NO",
        "request_hash text NO", "response_status integer YES", "response_headers jsonb YES", "response_body jsonb YES",
        "created_at timestamp with time zone NO",
      ].join(", "),
    );
    const pk = await db.admin(
      `select string_agg(a.attname, ', ' order by k.ord)
         from pg_index i
         cross join lateral unnest(i.indkey) with ordinality as k(attnum, ord)
         join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
        where i.indrelid = 'chassis_idempotency'::regclass and i.indisprimary`,
      "sample",
    );
    expect(pk).toBe("tenant_id, caller_sub, client_id, route, key");
  });
});
