import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CHASSIS_GLOBAL_TABLES, checkTenantFirstAndRls, migrationGates, startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestPostgres } from "@outer-pale/chassis-testing";
import { migrate } from "../src/index.js";
import { DbSettings } from "../src/settings.js";

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
const TRACER_DIR = here("./fixtures/migrations/tracer");
const CHASSIS_MIGRATIONS = here("../migrations");
const TABLES = ["chassis_outbox", "chassis_heartbeat", "chassis_inbox", "chassis_parked", "chassis_delivery"];

let pg: TestPostgres;
let emptyService: string;

function settings(): DbSettings {
  return { host: pg.host, port: pg.port, poolMax: 1, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
}
const run = (service: string, serviceDir: string) => migrate({ service, settings: settings(), password: pg.password, serviceDir });
const q = (sql: string): Promise<string> => pg.admin(sql, "sample");
const priv = async (role: string, table: string, privilege: string): Promise<boolean> =>
  (await q(`select has_table_privilege('${role}', 'public.${table}', '${privilege}')`)) === "t";

beforeAll(async () => {
  pg = await startTestPostgres({ logical: true, services: ["sample", "bare"] });
  emptyService = mkdtempSync(join(tmpdir(), "events-tables-"));
  mkdirSync(join(emptyService, "migrations"));
  await run("sample", TRACER_DIR);
  await run("bare", emptyService);
}, 240_000);
afterAll(async () => {
  await pg?.stop();
  if (emptyService) rmSync(emptyService, { recursive: true, force: true });
}, 60_000);

describe("chassis event tables (0002_events.sql)", () => {
  it("tracer: migrate creates the outbox and its publication", async () => {
    expect(await q("show wal_level")).toBe("logical");
    expect(await q("select count(*) from pg_publication_tables where pubname = 'chassis_outbox_pub' and tablename = 'chassis_outbox'")).toBe("1");
  });

  it("chassis-tables-match-design: every column of the five tables equals the hand-written snapshot", async () => {
    const snapshot = JSON.parse(readFileSync(here("./fixtures/events-tables.snapshot.json"), "utf8")) as Record<string, unknown>;
    const out = await q(
      `select json_object_agg(table_name, cols) from (
         select table_name, json_agg(json_build_object('name', column_name, 'type', data_type, 'nullable', is_nullable,
                'default', column_default, 'identity', is_identity) order by ordinal_position) as cols
           from information_schema.columns
          where table_schema = 'public' and table_name in (${TABLES.map((t) => `'${t}'`).join(", ")})
          group by table_name) t`,
    );
    expect(JSON.parse(out)).toEqual(snapshot);
  });

  it("E7-W-4: the outbox has no ce_source and no content_type column", async () => {
    expect(await q("select count(*) from information_schema.columns where table_name = 'chassis_outbox' and column_name in ('ce_source', 'content_type')")).toBe("0");
  });

  it("chassis_outbox_version is unique, partial on kind = 'event', over the four columns in order (E7-W-9)", async () => {
    const row = JSON.parse(
      await q(
        `select json_build_object('unique', i.indisunique, 'pred', pg_get_expr(i.indpred, i.indrelid),
                'cols', (select json_agg(a.attname order by k.ord) from unnest(i.indkey) with ordinality as k(attnum, ord)
                           join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum))
           from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname = 'chassis_outbox_version'`,
      ),
    ) as { unique: boolean; pred: string; cols: string[] };
    expect(row.unique).toBe(true);
    expect(row.pred).toBe("(kind = 'event'::text)");
    expect(row.cols).toEqual(["ce_tenantid", "aggregatetype", "aggregateid", "ce_aggregateversion"]);
  });

  it("the publication covers exactly the outbox and the heartbeat, for insert and update only", async () => {
    expect(await q("select pubinsert::text || pubupdate::text || pubdelete::text || pubtruncate::text from pg_publication where pubname = 'chassis_outbox_pub'")).toBe("truetruefalsefalse");
    expect(await q("select string_agg(tablename, ',' order by tablename) from pg_publication_tables where pubname = 'chassis_outbox_pub'")).toBe("chassis_heartbeat,chassis_outbox");
  });

  it("the cdc role reads the outbox and the heartbeat, writes the heartbeat, and touches nothing else (T-04-02)", async () => {
    expect(await priv("sample_cdc", "chassis_outbox", "select")).toBe(true);
    expect(await priv("sample_cdc", "chassis_heartbeat", "select")).toBe(true);
    expect(await priv("sample_cdc", "chassis_heartbeat", "insert")).toBe(true);
    expect(await priv("sample_cdc", "chassis_heartbeat", "update")).toBe(true);
    expect(await priv("sample_cdc", "chassis_outbox", "insert")).toBe(false);
    expect(await priv("sample_cdc", "chassis_inbox", "select")).toBe(false);
    expect(await priv("sample_cdc", "chassis_idempotency", "select")).toBe(false);
  });

  it("the app role can select and insert on the outbox but never update, delete or truncate it (T-04-01)", async () => {
    expect(await priv("sample_app", "chassis_outbox", "select")).toBe(true);
    expect(await priv("sample_app", "chassis_outbox", "insert")).toBe(true);
    for (const p of ["update", "delete", "truncate"]) expect(await priv("sample_app", "chassis_outbox", p)).toBe(false);
  });

  it("0002_events.sql passes the migration gates", () => {
    const dir = mkdtempSync(join(tmpdir(), "events-gates-"));
    try {
      cpSync(CHASSIS_MIGRATIONS, dir, { recursive: true });
      expect(migrationGates({ dir }).findings).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the tenancy check passes on a migrated database with no service tables, with the five tables global (Pitfall 9)", async () => {
    for (const t of TABLES) expect(CHASSIS_GLOBAL_TABLES).toContain(t);
    const failures = await checkTenantFirstAndRls(
      { host: pg.host, port: pg.port, database: "bare", user: "postgres", password: pg.password },
      { migrationsDir: join(emptyService, "migrations"), chassisMigrationsDir: CHASSIS_MIGRATIONS },
    );
    expect(failures).toEqual([]);
  });
});
