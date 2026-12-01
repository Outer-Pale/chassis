import { sql } from "kysely";
import type pg from "pg";

/** The columns that identify a stored response (`chassis_idempotency`, design checkpoint 4.5). */
export interface IdempotencyScope {
  tenant_id: string;
  caller_sub: string;
  client_id: string;
  route: string;
  key: string;
}

/** A stored response, as read. */
export interface StoredIdempotency {
  request_hash: string;
  response_status: number | null;
  response_headers: Record<string, string> | null;
  response_body: unknown;
}

/** The store chassis-http's `http({ db })` takes; the two packages meet by shape, not by import (D-04). */
export interface IdempotencyStore {
  read(scope: IdempotencyScope): Promise<StoredIdempotency | undefined>;
  /** First statement of the handler's transaction: claims the key under `lock_timeout` 100 ms, then restores the setting. */
  begin(trx: unknown, scope: IdempotencyScope, requestHash: string): Promise<void>;
  /** Fills in the 2xx response on the row `begin` claimed, in the same transaction. */
  complete(trx: unknown, record: IdempotencyScope & { response_status: number; response_headers: Record<string, string>; response_body: unknown }): Promise<void>;
  /** Removes the claimed row, for a response that is not a 2xx (the key can be used again). */
  release(trx: unknown, scope: IdempotencyScope): Promise<void>;
}

/** How long a twin waits on a running request's key before it is told 409 (D-19). */
const KEY_LOCK_TIMEOUT = "100ms";

/** What `insert` needs of a transaction: Kysely's executor, as `db.tx` passes it. */
type Executable = Parameters<ReturnType<typeof sql>["execute"]>[0];

/**
 * The idempotency store over `chassis_idempotency` (a global table, no row-level security: only chassis code reads it).
 * `read` is a plain pooled read. `begin`, `complete` and `release` run in the handler's `db.tx` transaction (through the request's
 * `chassis.tx.hooks`), so the key and its stored response commit with the change or not at all.
 *
 * Response bodies are stored as jsonb: a replay is equal JSON (key order and spacing normalised), not the same bytes.
 */
export function createIdempotencyStore(db: { readonly pool: pg.Pool }): IdempotencyStore {
  return {
    async read(scope) {
      const r = await db.pool.query<StoredIdempotency>(
        `select request_hash, response_status, response_headers, response_body from chassis_idempotency
         where tenant_id = $1 and caller_sub = $2 and client_id = $3 and route = $4 and key = $5`,
        [scope.tenant_id, scope.caller_sub, scope.client_id, scope.route, scope.key],
      );
      return r.rows[0];
    },
    async begin(trx, scope, requestHash) {
      // The saved value is read, never assumed, so the handler's own locks keep their normal wait (T-03-57).
      const saved = (await sql<{ v: string }>`select current_setting('lock_timeout') as v`.execute(trx as Executable)).rows[0]?.v ?? "0";
      await sql`select set_config('lock_timeout', ${KEY_LOCK_TIMEOUT}, true)`.execute(trx as Executable);
      // A twin that is still running holds this key uncommitted: this insert waits, then fails 55P03.
      // A twin that already committed fails it at once with 23505. Either aborts the transaction.
      await sql`insert into chassis_idempotency (tenant_id, caller_sub, client_id, route, key, request_hash)
        values (${scope.tenant_id}, ${scope.caller_sub}, ${scope.client_id}, ${scope.route}, ${scope.key}, ${requestHash})`.execute(trx as Executable);
      await sql`select set_config('lock_timeout', ${saved}, true)`.execute(trx as Executable);
    },
    async complete(trx, r) {
      const body = r.response_body === undefined ? null : JSON.stringify(r.response_body);
      await sql`update chassis_idempotency
        set response_status = ${r.response_status}, response_headers = ${JSON.stringify(r.response_headers)}::jsonb, response_body = ${body}::jsonb
        where tenant_id = ${r.tenant_id} and caller_sub = ${r.caller_sub} and client_id = ${r.client_id} and route = ${r.route} and key = ${r.key}`.execute(trx as Executable);
    },
    async release(trx, scope) {
      await sql`delete from chassis_idempotency
        where tenant_id = ${scope.tenant_id} and caller_sub = ${scope.caller_sub} and client_id = ${scope.client_id} and route = ${scope.route} and key = ${scope.key}`.execute(trx as Executable);
    },
  };
}
