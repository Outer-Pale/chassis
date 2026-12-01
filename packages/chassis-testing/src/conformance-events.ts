import pg from "pg";
import { readOutbox, type OutboxRecord } from "./outbox-assert.js";
import type { ConformanceConnection } from "./conformance-tenancy.js";

/** `[name, data_type, is_nullable, column_default, is_identity]`, as `information_schema.columns` prints them. */
type ColumnShape = readonly [string, string, string, string | null, string];

/**
 * The five chassis event tables of design checkpoint 4.2, written out here on purpose (as chassis-db's snapshot is): a
 * migration that drifts from the design fails the check, whatever chassis-db ships.
 */
export const EXPECTED_EVENT_TABLES: Readonly<Record<string, readonly ColumnShape[]>> = {
  chassis_outbox: [
    ["seq", "bigint", "NO", null, "YES"],
    ["id", "uuid", "NO", null, "NO"],
    ["kind", "text", "NO", null, "NO"],
    ["topic", "text", "NO", null, "NO"],
    ["aggregatetype", "text", "YES", null, "NO"],
    ["aggregateid", "text", "NO", null, "NO"],
    ["type", "text", "NO", null, "NO"],
    ["payload", "jsonb", "NO", null, "NO"],
    ["ce_subject", "text", "NO", null, "NO"],
    ["ce_time", "timestamp with time zone", "NO", "now()", "NO"],
    ["ce_dataschema", "text", "NO", null, "NO"],
    ["ce_tenantid", "text", "NO", null, "NO"],
    ["ce_aggregateversion", "bigint", "YES", null, "NO"],
    ["ce_correlationid", "text", "YES", null, "NO"],
    ["ce_causationid", "text", "YES", null, "NO"],
    ["ce_traceparent", "text", "YES", null, "NO"],
    ["ce_authtype", "text", "NO", null, "NO"],
    ["ce_authid", "text", "NO", null, "NO"],
    ["ce_authclaims", "text", "YES", null, "NO"],
    ["ce_specversion", "text", "NO", "'1.0'::text", "NO"],
  ],
  chassis_heartbeat: [
    ["id", "integer", "NO", null, "NO"],
    ["at", "timestamp with time zone", "NO", null, "NO"],
  ],
  chassis_inbox: [
    ["subscriber", "text", "NO", null, "NO"],
    ["source", "text", "NO", null, "NO"],
    ["id", "text", "NO", null, "NO"],
    ["received_at", "timestamp with time zone", "NO", "now()", "NO"],
  ],
  chassis_parked: [
    ["subscriber", "text", "NO", null, "NO"],
    ["partition_key", "text", "NO", null, "NO"],
    ["topic", "text", "NO", null, "NO"],
    ["kafka_partition", "integer", "NO", null, "NO"],
    ["kafka_offset", "bigint", "NO", null, "NO"],
    ["headers", "jsonb", "NO", null, "NO"],
    ["body", "jsonb", "NO", null, "NO"],
    ["attempts", "integer", "NO", null, "NO"],
    ["last_error", "text", "YES", null, "NO"],
    ["parked_at", "timestamp with time zone", "NO", "now()", "NO"],
  ],
  chassis_delivery: [
    ["subscriber", "text", "NO", null, "NO"],
    ["topic", "text", "NO", null, "NO"],
    ["kafka_partition", "integer", "NO", null, "NO"],
    ["kafka_offset", "bigint", "NO", null, "NO"],
    ["deliveries", "integer", "NO", null, "NO"],
  ],
};

/** The privileges `<db>_cdc` has and lacks (T-04-02): it reads the outbox, and reads and writes only the heartbeat. */
const CDC_PRIVILEGES: readonly (readonly [string, string, boolean])[] = [
  ["chassis_outbox", "select", true],
  ["chassis_outbox", "insert", false],
  ["chassis_heartbeat", "select", true],
  ["chassis_heartbeat", "insert", true],
  ["chassis_heartbeat", "update", true],
  ["chassis_inbox", "select", false],
  ["chassis_idempotency", "select", false],
];

async function withClient<T>(conn: ConformanceConnection, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ ...conn, application_name: "chassis-conformance" });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * `events: chassis tables match the design`. The five tables have the columns of design checkpoint 4.2, the partial
 * unique index `chassis_outbox_version` covers the four version columns for `kind = 'event'`, the publication
 * `chassis_outbox_pub` covers the outbox and the heartbeat for insert and update only, and `<db>_cdc` has its grants.
 * `conn` is any role that can read the catalog; the database name gives the role names. Returns the failures.
 */
export async function checkEventTables(conn: ConformanceConnection): Promise<string[]> {
  const failures: string[] = [];
  const cdc = `${conn.database}_cdc`;
  await withClient(conn, async (client) => {
    for (const [table, expected] of Object.entries(EXPECTED_EVENT_TABLES)) {
      const r = await client.query<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null; is_identity: string }>(
        "select column_name, data_type, is_nullable, column_default, is_identity from information_schema.columns where table_schema = 'public' and table_name = $1 order by ordinal_position",
        [table],
      );
      if (r.rows.length === 0) {
        failures.push(`table ${table} is missing`);
        continue;
      }
      const actual = r.rows.map((c) => JSON.stringify([c.column_name, c.data_type, c.is_nullable, c.column_default, c.is_identity]));
      const want = expected.map((c) => JSON.stringify(c));
      const missing = want.filter((w) => !actual.includes(w));
      const extra = actual.filter((a) => !want.includes(a));
      for (const w of missing) failures.push(`table ${table}: expected column ${w}, not found as written`);
      for (const a of extra) failures.push(`table ${table}: unexpected column ${a}`);
      if (missing.length === 0 && extra.length === 0 && JSON.stringify(actual) !== JSON.stringify(want)) failures.push(`table ${table}: columns are not in the designed order`);
    }

    const index = await client.query<{ indisunique: boolean; pred: string | null; cols: string[] | null }>(
      `select i.indisunique, pg_get_expr(i.indpred, i.indrelid) as pred,
              (select array_agg(a.attname::text order by k.ord) from unnest(i.indkey) with ordinality as k(attnum, ord)
                 join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum) as cols
         from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname = 'chassis_outbox_version'`,
    );
    const idx = index.rows[0];
    if (idx === undefined) failures.push("index chassis_outbox_version is missing");
    else {
      if (!idx.indisunique) failures.push("index chassis_outbox_version is not unique");
      if (idx.pred !== "(kind = 'event'::text)") failures.push(`index chassis_outbox_version is not partial on kind = 'event' (predicate ${String(idx.pred)})`);
      if (JSON.stringify(idx.cols) !== JSON.stringify(["ce_tenantid", "aggregatetype", "aggregateid", "ce_aggregateversion"])) {
        failures.push(`index chassis_outbox_version covers ${JSON.stringify(idx.cols)}, not ce_tenantid, aggregatetype, aggregateid, ce_aggregateversion`);
      }
    }

    const pub = await client.query<{ flags: string }>("select pubinsert::text || pubupdate::text || pubdelete::text || pubtruncate::text as flags from pg_publication where pubname = 'chassis_outbox_pub'");
    if (pub.rows[0] === undefined) failures.push("publication chassis_outbox_pub is missing");
    else {
      if (pub.rows[0].flags !== "truetruefalsefalse") failures.push("publication chassis_outbox_pub must publish insert and update only");
      const tables = await client.query<{ t: string | null }>("select string_agg(tablename, ',' order by tablename) as t from pg_publication_tables where pubname = 'chassis_outbox_pub'");
      if (tables.rows[0]?.t !== "chassis_heartbeat,chassis_outbox") failures.push(`publication chassis_outbox_pub covers ${String(tables.rows[0]?.t)}, not chassis_heartbeat,chassis_outbox`);
    }

    const role = await client.query("select 1 from pg_roles where rolname = $1", [cdc]);
    if (role.rows.length === 0) failures.push(`role ${cdc} does not exist`);
    else {
      for (const [table, privilege, want] of CDC_PRIVILEGES) {
        const has = await client.query<{ ok: boolean | null }>("select has_table_privilege($1::name, $2::text, $3::text) as ok", [cdc, `public.${table}`, privilege]).catch(() => undefined);
        // A table the service does not have (chassis_idempotency on a bare database) cannot be read either.
        const got = has?.rows[0]?.ok ?? false;
        if (got !== want) failures.push(`role ${cdc} ${want ? "lacks" : "has"} ${privilege} on ${table}`);
      }
    }
  });
  return failures;
}

/** `events: app role cannot rewrite the outbox`. `<db>_app` can select and insert on `chassis_outbox` and cannot update, delete or truncate it. */
export async function checkOutboxPrivileges(conn: ConformanceConnection, appRole: string): Promise<string[]> {
  return withClient(conn, async (client) => {
    const failures: string[] = [];
    for (const [privilege, want] of [["select", true], ["insert", true], ["update", false], ["delete", false], ["truncate", false]] as const) {
      const r = await client.query<{ ok: boolean }>("select has_table_privilege($1::name, 'public.chassis_outbox'::text, $2::text) as ok", [appRole, privilege]);
      if (r.rows[0]?.ok !== want) failures.push(`role ${appRole} ${want ? "lacks" : "has"} ${privilege} on chassis_outbox`);
    }
    return failures;
  });
}

/** The person the probes act as. Its tenant is the transaction's tenant. */
export interface EventCaller {
  sub: string;
  client_id: string;
  tenant: string;
}

/** What each probe receives: the caller to act as. */
export interface EventProbeContext {
  caller: EventCaller;
}

/**
 * Functions the service's own test supplies, so chassis-testing imports neither chassis-db nor chassis-events (D-07).
 * Each runs real service code inside a `db.tx` whose context carries `ctx.caller`.
 */
export interface EventProbes {
  /** Makes one change that publishes one event, as the caller, and commits. */
  create(ctx: EventProbeContext): Promise<unknown>;
  /** Tries to publish an event type the service did not declare. It must reject. */
  writeUndeclared(ctx: EventProbeContext): Promise<unknown>;
  /** Changes an aggregate and publishes nothing. The transaction must fail, and commit nothing. */
  changeWithoutEvent(ctx: EventProbeContext): Promise<unknown>;
}

/** The `conformance({ events })` option: the probes, and nothing else. It needs `database`. */
export interface ConformanceEvents {
  probes: EventProbes;
}

/** What the probe checks need: the caller, and the service's outbox read in full. */
export interface EventCheckContext extends EventProbeContext {
  readOutbox(): Promise<OutboxRecord[]>;
}

/** The caller the suite acts as. */
export const EVENT_CALLER: EventCaller = { sub: "conf-user", client_id: "conf-client", tenant: "t-conf" };

/** Read a service's whole outbox as `conn` (a role that can select from it). */
export async function readOutboxAs(conn: ConformanceConnection): Promise<OutboxRecord[]> {
  return withClient(conn, (client) => readOutbox(client, conn.database));
}

const seqs = (rows: readonly OutboxRecord[]): number[] => rows.map((r) => r.seq);

/** `events: undeclared type refused at write`. The probe rejects and leaves the outbox as it was. */
export async function checkUndeclaredTypeRefused(ctx: EventCheckContext, probe: EventProbes["writeUndeclared"]): Promise<string[]> {
  const before = seqs(await ctx.readOutbox());
  const failures: string[] = [];
  try {
    await probe(ctx);
    failures.push("undeclared type was written: the probe resolved");
  } catch {
    // Refused, as it must be.
  }
  const after = seqs(await ctx.readOutbox());
  if (JSON.stringify(after) !== JSON.stringify(before)) failures.push(`undeclared type was written: the outbox gained ${after.filter((s) => !before.includes(s)).length} row(s)`);
  return failures;
}

/**
 * `events: envelope from the caller`. A change made as {@link EVENT_CALLER} leaves exactly one outbox row whose actor
 * and tenant columns are the caller's, never anything service code chose (R-14).
 */
export async function checkEnvelopeFromCaller(ctx: EventCheckContext, probe: EventProbes["create"]): Promise<string[]> {
  const before = new Set(seqs(await ctx.readOutbox()));
  await probe(ctx);
  const added = (await ctx.readOutbox()).filter((r) => !before.has(r.seq));
  if (added.length !== 1) return [`the create probe left ${added.length} outbox row(s), not one`];
  const row = added[0] as OutboxRecord;
  const failures: string[] = [];
  const want: Record<string, string> = { ce_authid: ctx.caller.sub, ce_tenantid: ctx.caller.tenant, ce_authtype: "app_user" };
  for (const [column, value] of Object.entries(want)) {
    if (row[column] !== value) failures.push(`${column} is ${JSON.stringify(row[column])}, the caller's is ${JSON.stringify(value)}`);
  }
  let claims: unknown;
  try {
    claims = JSON.parse(String(row["ce_authclaims"]));
  } catch {
    claims = undefined;
  }
  if ((claims as { client_id?: unknown } | undefined)?.client_id !== ctx.caller.client_id) failures.push(`ce_authclaims is ${JSON.stringify(row["ce_authclaims"])}, it must carry the caller's client_id`);
  return failures;
}

/** `events: change without event fails commit` (A-6). The probe rejects and the outbox is as it was. */
export async function checkChangeWithoutEventFails(ctx: EventCheckContext, probe: EventProbes["changeWithoutEvent"]): Promise<string[]> {
  const before = seqs(await ctx.readOutbox());
  const failures: string[] = [];
  try {
    await probe(ctx);
    failures.push("a change without an event committed: the probe resolved");
  } catch {
    // The commit was refused, as it must be.
  }
  if (JSON.stringify(seqs(await ctx.readOutbox())) !== JSON.stringify(before)) failures.push("a change without an event changed the outbox");
  return failures;
}
