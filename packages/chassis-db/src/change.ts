import { sql } from "kysely";
import type { Kysely } from "kysely";
import type { Aggregate } from "./aggregate.js";
import type { TxResult } from "./extensions.js";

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

/** A {@link TxResult} whose `published` flag the transaction may set. */
export type MutableTxResult = { -readonly [K in keyof TxResult]: TxResult[K] };

/** Per-transaction state: the aggregate this transaction has claimed, and the results made so far. */
export interface ChangeState {
  claimed: { readonly label: string; readonly key: string } | undefined;
  readonly results: MutableTxResult[];
  readonly byResult: WeakMap<object, MutableTxResult>;
}

export function newChangeState(): ChangeState {
  return { claimed: undefined, results: [], byResult: new WeakMap() };
}

/** Append `entry` to the results and index it by the value handed to the caller. */
export function recordResult(state: ChangeState, entry: MutableTxResult, result: object): void {
  state.results.push(entry);
  state.byResult.set(result, entry);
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
  const result: ChangeResult = { version: Number(row["version"]), row };
  recordResult(state, { aggregate: agg.type, table: agg.table, id, version: result.version, op: "change", published: false }, result);
  return result;
}

/**
 * Insert one row for the current tenant at version 1 and claim its aggregate (D-10). `row` cannot set `version` or
 * `tenant_id`; `id` may be given, otherwise the table's default makes one.
 */
export async function runCreate(
  trx: Kysely<any>,
  state: ChangeState,
  agg: Aggregate,
  row: Record<string, unknown>,
  options?: ChangeOptions,
): Promise<ChangeResult> {
  for (const key of ["version", "tenant_id"]) {
    if (key in row) throw new Error(`trx.create: ${key} cannot be set`);
  }
  const given = row["id"];
  if (given !== undefined) claim(state, agg, String(given), options);
  // A row without an id is a new aggregate, so it can never be the one already claimed: refuse before inserting.
  else if (state.claimed !== undefined && options?.reason === undefined) throw new SecondAggregateError(state.claimed.label, `${agg.type} (new)`);
  const rows = await trx
    .insertInto(agg.table)
    .values({ ...row, tenant_id: sql`current_setting('chassis.tenant_id')`, version: 1 })
    .returningAll()
    .execute();
  const created = rows[0] as Record<string, unknown>;
  const id = String(created["id"]);
  if (given === undefined) claim(state, agg, id, options);
  const result: ChangeResult = { version: 1, row: created };
  recordResult(state, { aggregate: agg.type, table: agg.table, id, version: 1, op: "create", published: false }, result);
  return result;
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
  const result: DeleteResult = { version: version + 1 };
  recordResult(state, { aggregate: agg.type, table: agg.table, id, version: version + 1, op: "delete", published: false }, result);
  return result;
}
