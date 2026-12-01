import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { dbName } from "./settings.js";
import type { DbSettings } from "./settings.js";
import { makeTx } from "./tx.js";
import type { TxFn } from "./tx.js";

/** A pooled, tenant-scoped database handle. */
export interface Db<DB = unknown> {
  /** Run `fn` in one transaction with the caller's tenant and the request's remaining budget set. */
  readonly tx: TxFn<DB>;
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
  const kysely = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  return {
    tx: makeTx<DB>(kysely, settings.defaultStatementTimeoutMs),
    pool,
    destroy: () => kysely.destroy(),
  };
}
