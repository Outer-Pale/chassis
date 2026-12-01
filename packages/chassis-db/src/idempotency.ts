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
  insert(trx: unknown, record: IdempotencyScope & StoredIdempotency & { response_status: number }): Promise<void>;
}

/** What `insert` needs of a transaction: Kysely's executor, as `db.tx` passes it. */
type Executable = Parameters<ReturnType<typeof sql>["execute"]>[0];

/**
 * The idempotency store over `chassis_idempotency` (a global table, no row-level security: only chassis code reads it).
 * `read` is a plain pooled read. `insert` runs in the handler's `db.tx` transaction (through the request's
 * `chassis.tx.hooks`), so the stored response commits with the change or not at all.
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
    async insert(trx, r) {
      const body = r.response_body === undefined ? null : JSON.stringify(r.response_body);
      await sql`insert into chassis_idempotency
        (tenant_id, caller_sub, client_id, route, key, request_hash, response_status, response_headers, response_body)
        values (${r.tenant_id}, ${r.caller_sub}, ${r.client_id}, ${r.route}, ${r.key}, ${r.request_hash}, ${r.response_status},
                ${JSON.stringify(r.response_headers)}::jsonb, ${body}::jsonb)`.execute(trx as Executable);
    },
  };
}
