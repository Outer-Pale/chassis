import { sql } from "kysely";
import type { Db, SessionClient, Trx } from "@outer-pale/chassis-db";
import type { Envelope } from "../envelope.js";
import type { RecordPosition } from "./delivery.js";
import { clearDelivery, recordHandled } from "./inbox.js";
import { messageContext } from "./message-context.js";
import type { ConsumedMessage, Handler, ResolvedHandler } from "./loop.js";

/** Audit record written by `commit(conn, { audit })` in the same transaction as the inbox row (design checkpoint 4.2). */
export interface CommitAudit {
  readonly action: string;
  /** The audit type's major version. Default 1. */
  readonly major?: number;
  readonly payload: unknown;
}

/**
 * Records the outcome of an `outsideTransaction` handler: one transaction that writes the inbox row, deletes the
 * delivery row and, with `audit`, writes the audit outbox row. Runs on `connection` when given, else on the session
 * connection that holds the key lock. With `audit` the transaction is a `db.tx` of the service (the audit insert needs
 * the service's declared audit types); the inbox row, the delivery row and the audit row still commit together. Call it
 * once, and only when the work is done: a handler that returns without it has failed.
 */
export type OutsideCommit = (connection?: SessionClient, options?: { readonly audit?: CommitAudit }) => Promise<void>;

/** What an `outsideTransaction` handler receives. */
export interface OutsideInput {
  readonly message: ConsumedMessage;
  readonly commit: OutsideCommit;
  /** The dedicated connection holding the key's session lock. Pass it to `commit`, or use it for the lock check. */
  readonly connection: SessionClient;
}

/** Runs with no transaction open: the handler's own work, then `commit`. */
export type OutsideHandler = (input: OutsideInput) => Promise<void>;

/** A handler for one `ce_type` on one topic, run in `outsideTransaction` mode (used by `permissions`; design checkpoint 4.2). */
export interface OutsideHandlerRegistration {
  readonly mode: "outsideTransaction";
  readonly topic: string;
  readonly type: string;
  readonly handle: OutsideHandler;
  /** The sender's contract schema directory, as for a transaction-mode handler. */
  readonly schemas: string;
}

/** The text of the failure when an outsideTransaction handler returns without calling `commit`. */
export const NO_COMMIT_ERROR = "outsideTransaction handler returned without calling commit()";

/** Turns a registration of either mode into the resolved form the loop, the retry timer and redrive share. */
export function resolveRegistration(h: { readonly mode?: "transaction" | "outsideTransaction"; readonly handle: Handler | OutsideHandler }, problems: (payload: unknown) => string[]): ResolvedHandler {
  if (h.mode === "outsideTransaction") {
    const outside = h.handle as OutsideHandler;
    return {
      problems,
      outside,
      // The retry timer and redrive branch on `outside` and call `runOutside`; nothing calls `handle(trx, message)` for this mode.
      handle: () => Promise.reject(new Error("an outsideTransaction handler is run by runOutside, never inside a transaction")),
    };
  }
  return { problems, handle: h.handle as Handler };
}

/** The statements that end the record's life in the delivery table, in both forms `commit` needs. */
export interface Finish {
  raw(conn: SessionClient): Promise<void>;
  tx(trx: Trx): Promise<void>;
}

/** The delivery row of a freshly consumed record. */
export function finishDelivery(at: RecordPosition): Finish {
  return {
    raw: async (conn) => {
      await conn.query("delete from chassis_delivery where subscriber = $1 and topic = $2 and kafka_partition = $3 and kafka_offset = $4", [at.subscriber, at.topic, at.partition, at.offset.toString()]);
    },
    tx: (trx) => clearDelivery(trx, at),
  };
}

/** The position of a parked record: what the retry timer and redrive hand to `runOutside` and `parkedFinish`. */
export interface ParkedPosition {
  readonly topic: string;
  readonly partition: number;
  readonly offset: bigint;
}

/** The parked row of a retried or redriven record: success deletes exactly that row, in the same transaction as the inbox row. */
export function parkedFinish(subscriber: string, partitionKey: string, at: ParkedPosition): Finish {
  return {
    raw: async (conn) => {
      await conn.query("delete from chassis_parked where subscriber = $1 and partition_key = $2 and topic = $3 and kafka_partition = $4 and kafka_offset = $5", [subscriber, partitionKey, at.topic, at.partition, at.offset.toString()]);
    },
    tx: async (trx) => {
      await sql`delete from chassis_parked where subscriber = ${subscriber} and partition_key = ${partitionKey} and topic = ${at.topic} and kafka_partition = ${at.partition} and kafka_offset = ${at.offset.toString()}`.execute(trx);
    },
  };
}

/** The hash both the transaction lock and the session lock use, so redrive and the consumer meet on one key (design checkpoint 4.2). */
const LOCK_KEY = "hashtext($1::text || ':' || $2::text)";

export interface OutsideRun {
  readonly db: Db;
  readonly subscriber: string;
  readonly partitionKey: string;
  readonly envelope: Envelope;
  readonly message: ConsumedMessage;
  readonly handle: OutsideHandler;
  readonly finish: Finish;
  /**
   * Set by the retry timer and redrive: the record is this parked head. It does not wait behind itself, and it is
   * only run while its parked row still exists under the lock. The live consumer path leaves this unset, so it keeps
   * waiting behind any parked record of its key.
   */
  readonly parkedHead?: ParkedPosition;
}

/** How the run ended. `failure` is the handler's error or the missing commit; the caller parks the record, after the lock is gone. */
export type OutsideResult =
  | { readonly kind: "handled" }
  | { readonly kind: "duplicate" }
  | { readonly kind: "behind" }
  /** Only with `parkedHead`: the parked row is gone (redriven or discarded meanwhile), so nothing ran. */
  | { readonly kind: "changed" }
  | { readonly kind: "failed"; readonly failure: unknown };

/** The inbox row and the finish statement as plain queries, in one transaction on `conn`. */
async function commitOnConnection(conn: SessionClient, run: OutsideRun): Promise<void> {
  await conn.query("begin");
  try {
    await conn.query("select set_config('chassis.tenant_id', $1, true)", [run.envelope.tenantid]);
    await conn.query("insert into chassis_inbox (subscriber, source, id) values ($1, $2, $3) on conflict do nothing", [run.subscriber, run.envelope.source, run.envelope.id]);
    await run.finish.raw(conn);
    await conn.query("commit");
  } catch (error) {
    await conn.query("rollback").catch(() => undefined);
    throw error;
  }
}

/** The same writes through the service's `db.tx`, with the audit row beside them. */
async function commitWithAudit(run: OutsideRun, audit: CommitAudit): Promise<void> {
  await run.db.tx(messageContext(run.envelope), async (trx) => {
    const withAudit = trx as Trx & { audit?: (action: string, major: number, payload: unknown) => Promise<void> };
    if (typeof withAudit.audit !== "function") throw new Error("commit(conn, { audit }) needs a Db created with the events(...) extension");
    await recordHandled(trx, run.subscriber, run.envelope.source, run.envelope.id);
    await run.finish.tx(trx);
    await withAudit.audit(audit.action, audit.major ?? 1, audit.payload);
  });
}

/** The parked-row check: any parked row of the key, except the head being retried. */
function behindQuery(run: OutsideRun, lockArgs: string[]): [string, unknown[]] {
  const head = run.parkedHead;
  if (head === undefined) return ["select 1 from chassis_parked where subscriber = $1 and partition_key = $2 limit 1", lockArgs];
  return ["select 1 from chassis_parked where subscriber = $1 and partition_key = $2 and not (topic = $3 and kafka_partition = $4 and kafka_offset = $5) limit 1", [...lockArgs, head.topic, head.partition, head.offset.toString()]];
}

/**
 * Runs an `outsideTransaction` handler (design checkpoint 4.2, E7-C-9). The caller has already done the delivery
 * count, sender, schema, parked-key and inbox-read checks. This takes the key's lock as a session lock on a dedicated
 * connection (so no transaction is held across the handler's external calls), re-reads the inbox and the parked rows
 * under it, runs the handler and releases the lock. Only `commit` records success; a handler that returns without it
 * has failed.
 */
export async function runOutside(run: OutsideRun): Promise<OutsideResult> {
  return run.db.session(async (conn): Promise<OutsideResult> => {
    const lockArgs = [run.subscriber, run.partitionKey];
    await conn.query(`select pg_advisory_lock(${LOCK_KEY})`, lockArgs);
    let result: OutsideResult;
    try {
      // Another process may have handled or parked the key between the checks and the lock.
      const inbox = await conn.query("select 1 from chassis_inbox where subscriber = $1 and source = $2 and id = $3", [run.subscriber, run.envelope.source, run.envelope.id]);
      if (inbox.rows.length > 0) {
        await conn.query("begin");
        try {
          await run.finish.raw(conn);
          await conn.query("commit");
        } catch (error) {
          await conn.query("rollback").catch(() => undefined);
          throw error;
        }
        result = { kind: "duplicate" };
      } else if (run.parkedHead !== undefined && (await conn.query("select 1 from chassis_parked where subscriber = $1 and partition_key = $2 and topic = $3 and kafka_partition = $4 and kafka_offset = $5", [...lockArgs, run.parkedHead.topic, run.parkedHead.partition, run.parkedHead.offset.toString()])).rows.length === 0) {
        result = { kind: "changed" };
      } else if ((await conn.query(...behindQuery(run, lockArgs))).rows.length > 0) {
        result = { kind: "behind" };
      } else {
        let committed = false;
        const commit: OutsideCommit = async (connection, options) => {
          if (committed) throw new Error("commit() was already called for this record");
          if (options?.audit === undefined) await commitOnConnection(connection ?? conn, run);
          else await commitWithAudit(run, options.audit);
          committed = true;
        };
        try {
          await run.handle({ message: run.message, commit, connection: conn });
          result = committed ? { kind: "handled" } : { kind: "failed", failure: new Error(NO_COMMIT_ERROR) };
        } catch (error) {
          // A handler that threw after commit() succeeded has still handled the record: the inbox row is there.
          result = committed ? { kind: "handled" } : { kind: "failed", failure: error };
        }
      }
    } finally {
      // Throwing here makes db.session destroy the connection, which drops the lock as well.
      await conn.query(`select pg_advisory_unlock(${LOCK_KEY})`, lockArgs);
    }
    return result;
  });
}
