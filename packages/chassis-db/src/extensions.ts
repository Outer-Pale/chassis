import { sql } from "kysely";
import type { Kysely } from "kysely";
import { VersionConflictError } from "./change.js";
import { recordResult } from "./change.js";
import type { ChangeResult, ChangeState, DeleteResult } from "./change.js";
import type { TxContext } from "./tx.js";

const PROBLEM = Symbol.for("chassis.problem");

/** One create, change or delete made in a transaction, as extensions read it (D-10). */
export interface TxResult {
  /** The aggregate type, for example `example`. */
  readonly aggregate: string;
  readonly table: string;
  readonly id: string;
  /** The version the row holds after this operation (n + 1 for a delete). */
  readonly version: number;
  readonly op: "create" | "change" | "delete";
  /** True once an extension has published an event for this result. */
  readonly published: boolean;
}

/** What an extension sees of the transaction: the results so far, and a way to mark one published. */
export interface TxState {
  /** Every create, change and delete so far, in order. */
  readonly results: readonly TxResult[];
  /** The record for a value returned by `trx.create`, `trx.change`, `trx.delete` or {@link advanceVersion}. */
  resultOf(result: ChangeResult | DeleteResult): TxResult | undefined;
  /** Record that an event now exists for `result`. */
  markPublished(result: ChangeResult | DeleteResult): void;
  /** Record `next` as the continuation of `from` (the row moved to `next.version`). Used by {@link advanceVersion}. */
  recordAdvance(from: ChangeResult | DeleteResult, next: ChangeResult): void;
}

/**
 * An extension to `db.tx` (D-07). `attach` returns methods that are added to every transaction handle; `beforeCommit`
 * runs inside the transaction after the request's own hooks, and a throw there rolls the whole transaction back.
 * The events package implements this; this package does not import it.
 */
export interface TxExtension {
  readonly name: string;
  attach(trx: Kysely<any>, ctx: TxContext, state: TxState): Record<string, unknown>;
  beforeCommit?(trx: Kysely<any>, ctx: TxContext, state: TxState): Promise<void>;
}

/** `advanceVersion` was given a delete result: a deleted row has no version to advance. */
export class AdvanceDeleteError extends Error {
  readonly [PROBLEM] = { status: 500, code: "internal-error" } as const;
  constructor(aggregate: string, id: string) {
    super(`${aggregate} ${id} was deleted in this transaction; a second event for a delete cannot take a new version`);
    this.name = "AdvanceDeleteError";
  }
}

/** Build the extension-facing view of a transaction's state. */
export function txStateView(state: ChangeState): TxState {
  return {
    results: state.results,
    resultOf: (r) => state.byResult.get(r),
    markPublished: (r) => {
      const entry = state.byResult.get(r);
      if (entry === undefined) throw new Error("markPublished: this result was not made by this transaction");
      entry.published = true;
    },
    recordAdvance: (from, next) => {
      const entry = state.byResult.get(from);
      if (entry === undefined) throw new Error("recordAdvance: this result was not made by this transaction");
      recordResult(state, { aggregate: entry.aggregate, table: entry.table, id: entry.id, version: next.version, op: "change", published: false }, next);
    },
  };
}

/**
 * Move the row behind `result` from version n to n + 1 in one `UPDATE ... WHERE version = n` and return the new result
 * (OQ-4). An extension calls this when a second event is published for one change, so each event's `ce_aggregateversion`
 * is a version the row held and `chassis_outbox_version` never refuses it. 412 if the row is no longer at n.
 */
export async function advanceVersion(trx: Kysely<any>, state: TxState, result: ChangeResult | DeleteResult): Promise<ChangeResult> {
  const entry = state.resultOf(result);
  if (entry === undefined) throw new Error("advanceVersion: this result was not made by this transaction");
  if (entry.op === "delete") throw new AdvanceDeleteError(entry.aggregate, entry.id);
  const rows = await trx
    .updateTable(entry.table)
    .set({ version: sql`version + 1` })
    .where(sql<boolean>`tenant_id = current_setting('chassis.tenant_id')`)
    .where("id", "=", entry.id)
    .where("version", "=", entry.version)
    .returningAll()
    .execute();
  const row = rows[0] as Record<string, unknown> | undefined;
  if (row === undefined) throw new VersionConflictError(entry.aggregate, entry.id, entry.version);
  const next: ChangeResult = { version: Number(row["version"]), row };
  state.recordAdvance(result, next);
  return next;
}
