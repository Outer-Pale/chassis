import { sql } from "kysely";
import type { Kysely } from "kysely";
import type { Aggregate } from "./aggregate.js";

const PROBLEM = Symbol.for("chassis.problem");

/** Options for `trx.change` and `trx.delete`. */
export interface ChangeOptions {
  /** Why this transaction changes more than one aggregate. Required (non-empty) from the second aggregate on. */
  readonly reason?: string;
}

/** The change was made against a version the row no longer has: 412 `precondition-failed`, safe to retry after a re-read. */
export class VersionConflictError extends Error {
  readonly [PROBLEM] = { status: 412, code: "precondition-failed", retryable: true } as const;
  readonly aggregate: string;
  readonly id: string;
  readonly expected: number;
  constructor(aggregate: string, id: string, expected: number) {
    super(`${aggregate} ${id} is not at version ${expected}`);
    this.name = "VersionConflictError";
    this.aggregate = aggregate;
    this.id = id;
    this.expected = expected;
  }
}

/** No row with this id exists for the current tenant: 404 `not-found`. Another tenant's row looks the same. */
export class NotFoundError extends Error {
  readonly [PROBLEM] = { status: 404, code: "not-found" } as const;
  readonly aggregate: string;
  readonly id: string;
  constructor(aggregate: string, id: string) {
    super(`${aggregate} ${id} not found`);
    this.name = "NotFoundError";
    this.aggregate = aggregate;
    this.id = id;
  }
}

/** A transaction changed a second aggregate without saying why (D-17). */
export class SecondAggregateError extends Error {
  readonly first: string;
  readonly second: string;
  constructor(first: string, second: string) {
    super(`one transaction changes ${first} and ${second}; pass { reason } to say why`);
    this.name = "SecondAggregateError";
    this.first = first;
    this.second = second;
  }
}

/** What a change returns: the new version and the row as stored. */
export interface ChangeResult {
  readonly version: number;
  readonly row: Readonly<Record<string, unknown>>;
}

/** What a delete returns: the version the row would have had, n + 1. */
export interface DeleteResult {
  readonly version: number;
}

const RESERVED = new Set(["version", "id", "tenant_id"]);

/** Per-transaction state: the aggregate this transaction has claimed, and the after-commit callbacks. */
export interface ChangeState {
  claimed: { readonly label: string; readonly key: string } | undefined;
}

function claim(state: ChangeState, agg: Aggregate, id: string, options: ChangeOptions | undefined): void {
  const reason = options?.reason;
  if (reason !== undefined && reason.trim() === "") throw new Error("trx.change: reason must not be empty");
  const label = `${agg.type} ${id}`;
  const key = `${agg.type}\u0000${id}`;
  if (state.claimed === undefined) {
    state.claimed = { label, key };
  } else if (state.claimed.key !== key && reason === undefined) {
    throw new SecondAggregateError(state.claimed.label, label);
  }
}

function isSerializationFailure(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "40001";
}

// The row exists for this tenant (RLS filters too) but the version did not match, or it does not exist at all.
async function conflictOrMissing(trx: Kysely<any>, agg: Aggregate, id: string, version: number): Promise<Error> {
  const found = await sql`select 1 from ${sql.table(agg.table)} where tenant_id = current_setting('chassis.tenant_id') and id = ${id}`.execute(trx);
  return found.rows.length === 0 ? new NotFoundError(agg.type, id) : new VersionConflictError(agg.type, id, version);
}

/**
 * Check and increment the version in one statement:
 * `update ... set ..., version = version + 1 where tenant_id = $tenant and id = $id and version = $n returning *`.
 * Under READ COMMITTED the loser of a race waits for the winner, re-evaluates the WHERE and matches nothing.
 */
export async function runChange(
  trx: Kysely<any>,
  state: ChangeState,
  agg: Aggregate,
  id: string,
  version: number,
  fn: () => Record<string, unknown> | Promise<Record<string, unknown>>,
  options?: ChangeOptions,
): Promise<ChangeResult> {
  claim(state, agg, id, options);
  const values = await fn();
  for (const key of Object.keys(values)) {
    if (RESERVED.has(key)) throw new Error(`trx.change: ${key} cannot be set`);
  }
  let rows: readonly Record<string, unknown>[];
  try {
    rows = await trx
      .updateTable(agg.table)
      .set({ ...values, version: sql`version + 1` })
      .where(sql<boolean>`tenant_id = current_setting('chassis.tenant_id')`)
      .where("id", "=", id)
      .where("version", "=", version)
      .returningAll()
      .execute();
  } catch (e) {
    if (isSerializationFailure(e)) throw new VersionConflictError(agg.type, id, version);
    throw e;
  }
  const row = rows[0];
  if (row === undefined) throw await conflictOrMissing(trx, agg, id, version);
  return { version: Number(row["version"]), row };
}

/** Delete a row only at `version`; a delete is a change, so the result reports `version + 1`. */
export async function runDelete(
  trx: Kysely<any>,
  state: ChangeState,
  agg: Aggregate,
  id: string,
  version: number,
  options?: ChangeOptions,
): Promise<DeleteResult> {
  claim(state, agg, id, options);
  let rows: readonly Record<string, unknown>[];
  try {
    rows = await trx
      .deleteFrom(agg.table)
      .where(sql<boolean>`tenant_id = current_setting('chassis.tenant_id')`)
      .where("id", "=", id)
      .where("version", "=", version)
      .returning("version")
      .execute();
  } catch (e) {
    if (isSerializationFailure(e)) throw new VersionConflictError(agg.type, id, version);
    throw e;
  }
  if (rows[0] === undefined) throw await conflictOrMissing(trx, agg, id, version);
  return { version: version + 1 };
}
