import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

/** How to connect to the test database as one role. */
export interface ConformanceConnection {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

/** The first line of a migration file that makes every table it creates a chassis global table (no tenant, no RLS). */
export const GLOBAL_MARKER = "-- chassis:global";

/** The tables every chassis database has, and so the least the committed global list holds. */
export const CHASSIS_GLOBAL_TABLES: readonly string[] = [
  "chassis_idempotency",
  "chassis_outbox",
  "chassis_heartbeat",
  "chassis_inbox",
  "chassis_parked",
  "chassis_delivery",
  "chassis_migrations",
  "pgmigrations",
];
/** The tables node-pg-migrate creates in its own shape (design checkpoint 4.3); they are global by name. */
const TRACKING_TABLES: readonly string[] = ["chassis_migrations", "pgmigrations"];

/**
 * The `current_setting` comparison a tenant policy expression must be, as `pg_get_expr` prints it: the whole
 * expression, so `... or true` cannot ride along (M6).
 */
const TENANT_POLICY = /^\(*\s*tenant_id\s*=\s*\(?current_setting\('chassis\.tenant_id'(::text)?\)\)?\s*\)*$/;

const CREATE_TABLE = /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:"?public"?\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?/gi;

/** The tables created by the migration files in `dir` whose first line is {@link GLOBAL_MARKER}. */
export function markedGlobalTables(dir: string): string[] {
  const tables: string[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    const sql = readFileSync(join(dir, file), "utf8");
    if (sql.split(/\r?\n/, 1)[0]?.trim() !== GLOBAL_MARKER) continue;
    for (const m of sql.matchAll(CREATE_TABLE)) tables.push((m[1] ?? "").toLowerCase());
  }
  return tables;
}

async function withClient<T>(conn: ConformanceConnection, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ ...conn, application_name: "chassis-conformance" });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Inputs for {@link checkTenantFirstAndRls}. */
export interface TenantFirstOptions {
  /** The service's `migrations` directory. */
  migrationsDir: string;
  /** chassis-db's own shipped `migrations` directory. */
  chassisMigrationsDir: string;
  /** The service's global tables beyond the chassis ones: the committed list. */
  globalTables?: readonly string[];
}

/**
 * TN-1. Every table in `public` that is not global has `tenant_id text not null` leading its primary key and every
 * unique key, row-level security on, and a policy `tenant_id = current_setting('chassis.tenant_id')`; and the tables the
 * migration files mark `-- chassis:global`, with the two tracking tables, equal the committed list. Nothing reads a tenant
 * table round its policy (M6): every permissive policy on it has the tenant comparison, every view in `public` has
 * `security_invoker`, and there is no materialized view and no `security definer` function there. Returns the failures.
 * `admin` connects as a role that can read the catalog (any role can).
 */
export async function checkTenantFirstAndRls(admin: ConformanceConnection, options: TenantFirstOptions): Promise<string[]> {
  const failures: string[] = [];
  const marked = new Set([...markedGlobalTables(options.chassisMigrationsDir), ...markedGlobalTables(options.migrationsDir)]);
  const expected = new Set([...CHASSIS_GLOBAL_TABLES, ...(options.globalTables ?? [])]);
  const actual = new Set([...marked, ...TRACKING_TABLES]);
  for (const t of [...actual].sort()) {
    if (!expected.has(t)) failures.push(`table ${t} is marked global but is not in the committed global list`);
  }
  for (const t of [...expected].sort()) {
    if (!actual.has(t)) failures.push(`table ${t} is in the committed global list but no migration marks it ${GLOBAL_MARKER}`);
  }

  await withClient(admin, async (client) => {
    const tables = await client.query<{ relname: string; relrowsecurity: boolean; tenant_type: string | null; tenant_notnull: boolean | null }>(
      `select c.relname, c.relrowsecurity,
              (select format_type(a.atttypid, a.atttypmod) from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped) as tenant_type,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped) as tenant_notnull
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p')
        order by c.relname`,
    );
    const keys = await client.query<{ relname: string; indisprimary: boolean; first_col: string | null }>(
      `select c.relname, i.indisprimary,
              (select a.attname from pg_attribute a where a.attrelid = i.indrelid and a.attnum = i.indkey[0]) as first_col
         from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p') and (i.indisprimary or i.indisunique)`,
    );
    const policies = await client.query<{ relname: string; polname: string; permissive: boolean; qual: string | null; with_check: string | null }>(
      `select c.relname, p.polname, p.polpermissive as permissive, pg_get_expr(p.polqual, p.polrelid) as qual, pg_get_expr(p.polwithcheck, p.polrelid) as with_check
         from pg_policy p join pg_class c on c.oid = p.polrelid join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'`,
    );
    for (const t of tables.rows) {
      if (actual.has(t.relname) || marked.has(t.relname)) continue;
      const name = t.relname;
      if (t.tenant_type !== "text" || t.tenant_notnull !== true) {
        failures.push(`table ${name}: tenant_id must be text not null (found ${t.tenant_type ?? "no tenant_id column"}${t.tenant_type !== null && t.tenant_notnull !== true ? ", nullable" : ""})`);
      }
      const own = keys.rows.filter((k) => k.relname === name);
      if (!own.some((k) => k.indisprimary)) failures.push(`table ${name}: no primary key, tenant_id must lead it`);
      for (const k of own) {
        if (k.first_col !== "tenant_id") failures.push(`table ${name}: tenant_id must lead every ${k.indisprimary ? "primary" : "unique"} key (leads with ${k.first_col ?? "an expression"})`);
      }
      if (!t.relrowsecurity) failures.push(`table ${name}: RLS is not enabled`);
      const permissive = policies.rows.filter((p) => p.relname === name && p.permissive);
      const ok = permissive.some((p) => p.qual !== null && TENANT_POLICY.test(p.qual) && p.with_check !== null && TENANT_POLICY.test(p.with_check));
      if (!ok) failures.push(`table ${name}: no RLS policy with tenant_id = current_setting('chassis.tenant_id') in both its using and with check`);
      // Permissive policies are OR-ed, so one without the comparison opens the table to every tenant.
      for (const p of permissive) {
        const exprs = [p.qual, p.with_check].filter((e): e is string => e !== null);
        if (!exprs.every((e) => TENANT_POLICY.test(e))) failures.push(`table ${name}: permissive policy ${p.polname} lacks tenant_id = current_setting('chassis.tenant_id'), so it widens the tenant policy`);
      }
    }
    const views = await client.query<{ relname: string; relkind: string; invoker: boolean }>(
      `select c.relname, c.relkind,
              exists (select 1 from pg_options_to_table(c.reloptions) o
                       where o.option_name = 'security_invoker' and lower(o.option_value) in ('true', 'on', '1', 'yes', 't', 'y')) as invoker
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('v', 'm') order by c.relname`,
    );
    for (const v of views.rows) {
      if (v.relkind === "m") failures.push(`materialized view ${v.relname}: it has no row-level security, so it shows every tenant's rows`);
      else if (!v.invoker) failures.push(`view ${v.relname}: reads as its owner, round the tenant policy; create it with (security_invoker = true)`);
    }
    const definers = await client.query<{ proname: string }>(
      `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.prosecdef
          and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
        order by p.proname`,
    );
    for (const f of definers.rows) failures.push(`function ${f.proname}: security definer runs as its owner, round the tenant policy`);
  });
  return failures;
}

/**
 * TN-2. The role the service connects as owns no table in `public`, is not a superuser and has no BYPASSRLS.
 * `admin` is any connection that can read the catalog.
 */
export async function checkAppRoleNotOwner(admin: ConformanceConnection, appRole: string): Promise<string[]> {
  return withClient(admin, async (client) => {
    const failures: string[] = [];
    const role = await client.query<{ rolsuper: boolean; rolbypassrls: boolean }>("select rolsuper, rolbypassrls from pg_roles where rolname = $1", [appRole]);
    if (role.rows[0] === undefined) return [`role ${appRole} does not exist`];
    if (role.rows[0].rolsuper) failures.push(`role ${appRole} is a superuser`);
    if (role.rows[0].rolbypassrls) failures.push(`role ${appRole} has BYPASSRLS`);
    const owned = await client.query<{ relname: string }>(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p') and c.relowner = (select oid from pg_roles where rolname = $1) order by c.relname`,
      [appRole],
    );
    for (const t of owned.rows) failures.push(`role ${appRole} is the owner of table ${t.relname}`);
    return failures;
  });
}

/** The two tenants the suite seeds rows for: ids as an internal token carries them (UUIDs). */
export const TENANT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const TENANT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

/** The rows seeded for {@link TENANT_A} and {@link TENANT_B}. */
export interface SeededRows {
  a: string;
  b: string;
}

/** Quote an identifier for SQL. */
const ident = (s: string): string => `"${s.replaceAll('"', '""')}"`;

/**
 * Insert one row each for tenant A and tenant B into `table`, as a role that bypasses RLS (the superuser), and return their ids.
 * `columns` gives any other not-null columns. Seeding twice adds rows again.
 */
export async function seedTenantRows(superuser: ConformanceConnection, table: string, columns: Record<string, unknown> = {}): Promise<SeededRows> {
  return withClient(superuser, async (client) => {
    const names = ["tenant_id", ...Object.keys(columns)];
    const sql = `insert into ${ident(table)} (${names.map(ident).join(", ")}) values (${names.map((_, i) => `$${i + 1}`).join(", ")}) returning id::text as id`;
    const insert = async (tenant: string): Promise<string> => {
      const r = await client.query<{ id: string }>(sql, [tenant, ...Object.values(columns)]);
      const id = r.rows[0]?.id;
      if (id === undefined) throw new Error(`conformance: could not seed a row into ${table}`);
      return id;
    };
    return { a: await insert(TENANT_A), b: await insert(TENANT_B) };
  });
}

/**
 * TN-3, first half. A query with no `where` clause, in a transaction for tenant A as the service's own role, returns only
 * A's rows: at least the seeded one, and none of tenant B's.
 */
export async function checkForgetfulQuery(app: ConformanceConnection, table: string, seeded: SeededRows): Promise<string[]> {
  return withClient(app, async (client) => {
    await client.query("begin");
    try {
      await client.query("select set_config('chassis.tenant_id', $1, true)", [TENANT_A]);
      const r = await client.query<{ tenant_id: string; id: string }>(`select tenant_id, id::text as id from ${ident(table)}`);
      const failures: string[] = [];
      if (!r.rows.some((row) => row.id === seeded.a)) failures.push(`${table}: tenant A's own row is not visible to A`);
      const others = r.rows.filter((row) => row.tenant_id !== TENANT_A);
      if (others.length > 0) failures.push(`${table}: a query with no where clause in tenant A's transaction returned ${others.length} row(s) of another tenant`);
      return failures;
    } finally {
      await client.query("rollback");
    }
  });
}

/** What the route checks need from a built service and a token. */
export interface RouteCheckContext {
  call(method: string, url: string, headers: Record<string, string>, payload?: unknown): Promise<{ statusCode: number; headers: Record<string, unknown>; body: string }>;
  /** A valid internal token for the tenant. */
  tokenFor(tenant: string): Promise<string>;
}

const TOKEN_HEADER = "x-chassis-internal-token";
const withId = (url: string, id: string): string => url.replaceAll("{id}", encodeURIComponent(id));

/** TN-3, second half. A `GET` of tenant B's row, with a token for tenant A, answers 404. */
export async function checkAnotherTenantRowIs404(ctx: RouteCheckContext, read: { method: string; url: string }, seeded: SeededRows): Promise<string[]> {
  const token = await ctx.tokenFor(TENANT_A);
  const own = await ctx.call(read.method, withId(read.url, seeded.a), { [TOKEN_HEADER]: token });
  const other = await ctx.call(read.method, withId(read.url, seeded.b), { [TOKEN_HEADER]: token });
  const failures: string[] = [];
  if (own.statusCode !== 200) failures.push(`${read.method} ${read.url}: tenant A's own row answered ${own.statusCode}, not 200`);
  if (other.statusCode !== 404) failures.push(`${read.method} ${read.url}: tenant B's row, read as tenant A, answered ${other.statusCode}, not 404`);
  return failures;
}

/** The read route sends a strong `ETag`: a quoted number, with no `W/`. */
export async function checkReadSendsEtag(ctx: RouteCheckContext, read: { method: string; url: string }, seeded: SeededRows): Promise<string[]> {
  const res = await ctx.call(read.method, withId(read.url, seeded.a), { [TOKEN_HEADER]: await ctx.tokenFor(TENANT_A) });
  const etag = res.headers["etag"];
  if (res.statusCode !== 200) return [`${read.method} ${read.url}: answered ${res.statusCode}, not 200`];
  if (typeof etag !== "string" || !/^"\d+"$/.test(etag)) return [`${read.method} ${read.url}: no strong ETag header (got ${String(etag)})`];
  return [];
}

/** The change route answers 428 `precondition-required` without `If-Match` and 412 `precondition-failed` with a stale one. */
export async function checkIfMatch(ctx: RouteCheckContext, change: { method: string; url: string; payload?: unknown }, seeded: SeededRows): Promise<string[]> {
  const base = { [TOKEN_HEADER]: await ctx.tokenFor(TENANT_A) };
  const url = withId(change.url, seeded.a);
  const failures: string[] = [];
  const none = await ctx.call(change.method, url, base, change.payload);
  if (none.statusCode !== 428) failures.push(`${change.method} ${change.url}: without If-Match answered ${none.statusCode}, not 428`);
  else if (!none.body.includes("precondition-required")) failures.push(`${change.method} ${change.url}: 428 without the precondition-required code`);
  const stale = await ctx.call(change.method, url, { ...base, "if-match": '"999999"' }, change.payload);
  if (stale.statusCode !== 412) failures.push(`${change.method} ${change.url}: with a stale If-Match answered ${stale.statusCode}, not 412`);
  else if (!stale.body.includes("precondition-failed")) failures.push(`${change.method} ${change.url}: 412 without the precondition-failed code`);
  return failures;
}

/** A route as the declaration check sees it. */
export interface DeclaredRoute {
  method: string;
  path: string;
  idempotent?: unknown;
}

const CHANGE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const IDEMPOTENCY_VALUES = new Set(["required", "optional", "none"]);

/** Every create or change route declares `idempotent` as `required`, `optional` or `none`. */
export function checkRouteIdempotency(routes: readonly DeclaredRoute[]): string[] {
  const failures: string[] = [];
  for (const r of routes) {
    if (CHANGE_METHODS.has(r.method.toUpperCase()) && !(typeof r.idempotent === "string" && IDEMPOTENCY_VALUES.has(r.idempotent))) {
      failures.push(`${r.method} ${r.path}: idempotent must be 'required', 'optional' or 'none'`);
    }
  }
  return failures;
}
