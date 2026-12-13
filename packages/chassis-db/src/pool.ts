import type { Lifecycle } from "@outer-pale/chassis-core";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { observePool } from "./pool-metrics.js";
import { databaseReady } from "./ready.js";
import { dbName } from "./settings.js";
import type { DbSettings } from "./settings.js";
import { makeSession } from "./session.js";
import type { SessionClient } from "./session.js";
import type { TxExtension } from "./extensions.js";
import { makeTx } from "./tx.js";
import type { TxFn } from "./tx.js";

/** A pooled, tenant-scoped database handle. */
export interface Db<DB = unknown> {
  /** Run `fn` in one transaction with the caller's tenant and the request's remaining budget set. */
  readonly tx: TxFn<DB>;
  /** Lend one pooled connection to `fn` for its whole run (session locks); released when `fn` settles, destroyed if it throws. */
  session<T>(fn: (client: SessionClient) => Promise<T>): Promise<T>;
  /** The underlying pool (for its counts and for tests). */
  readonly pool: pg.Pool;
  /** Close the pool. */
  destroy(): Promise<void>;
}

/** Inputs for {@link createDb}. */
export interface CreateDbOptions {
  /** The service name; the database is `dbName(service)`. */
  service: string;
  settings: DbSettings;
  /** The password, from the `db-password` secret. */
  password: string;
  /** `app` (default) connects as `<db>_app`; `owner` as `<db>_owner` (migrate containers only). */
  role?: "app" | "owner";
  /** Receives idle-client errors. Defaults to writing one line to stderr. */
  onError?: (error: Error) => void;
  /** With `migrations`, `/readyz` fails while the database is down or a migration track is behind. */
  lifecycle?: Lifecycle;
  /** Where the migration files shipped with the service are (`<serviceDir>/migrations`). */
  migrations?: { serviceDir: string };
  /** Extensions that add methods to every `db.tx` transaction and may veto its commit (D-07). */
  extensions?: readonly TxExtension[];
}

/** Build the pool (as `<db>_app`, named after the service) behind Kysely. */
export function createDb<DB = unknown>(opts: CreateDbOptions): Db<DB> {
  const db = dbName(opts.service);
  const { settings } = opts;
  const pool = new pg.Pool({
    host: settings.host,
    port: settings.port,
    database: db,
    user: `${db}_${opts.role ?? "app"}`,
    password: opts.password,
    application_name: opts.service,
    max: settings.poolMax,
    connectionTimeoutMillis: settings.connectTimeoutMs,
    idle_in_transaction_session_timeout: settings.idleInTransactionTimeoutMs,
  });
  // An idle client that errors would otherwise be an unhandled 'error' event and crash the process.
  pool.on("error", opts.onError ?? ((e) => process.stderr.write(`chassis-db: idle client error: ${e.message}\n`)));
  // A checked-out client has no pool listener: if Postgres drops it between queries (a restart, S5), its 'error'
  // would crash the process. The error still fails the client's next query, and the pool drops it on release.
  pool.on("connect", (client) => client.on("error", () => undefined));
  const kysely = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  const unobserve = observePool(pool, `${db}_${opts.role ?? "app"}`);
  const result: Db<DB> = {
    tx: makeTx<DB>(kysely, settings.defaultStatementTimeoutMs, opts.extensions),
    session: makeSession(pool),
    pool,
    destroy: () => {
      unobserve();
      return kysely.destroy();
    },
  };
  if (opts.lifecycle && opts.migrations) opts.lifecycle.addReadinessCheck("database", databaseReady(result, opts.migrations));
  return result;
}
