import type { Db } from "@outer-pale/chassis-db";
import type { Envelope } from "../envelope.js";
import { readHeaders, toKafkaHeaders } from "../headers.js";
import { alreadyHandled, recordHandled } from "./inbox.js";
import { keyLock } from "./lock.js";
import { handlerKey } from "./loop.js";
import type { ConsumedMessage, HandlerRegistration, ResolvedHandler } from "./loop.js";
import { parkedFinish, resolveRegistration, runOutside } from "./outside-tx.js";
import type { OutsideHandlerRegistration } from "./outside-tx.js";
import { messageContext } from "./message-context.js";
import { isFinalRefusal } from "./final-refusal.js";
import { UNKNOWN_COMMAND_ERROR } from "./park.js";
import { HEAD_ORDER, HEAD_SELECT, deleteParked, dropRefusedParked, headIn, rowOf, samePosition } from "./retry.js";
import type { ParkedRow, Raw } from "./retry.js";
import { loadSchemas } from "./schemas.js";
import type { InstalledSchema } from "./schemas.js";

export interface RedriveOptions {
  // D-25: any table type, so a service passes its typed Db<DB> with no cast.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly db: Db<any>;
  /** The subscriber whose parked records are redriven (D-20). */
  readonly subscriber: string;
  /** The partition key whose parked records are redriven. */
  readonly key: string;
  /** The same registrations the subscriber runs with: a record is handled by (topic, type), after its schema check. */
  readonly handlers: readonly (HandlerRegistration | OutsideHandlerRegistration)[];
}

/** The record redrive stopped at, still parked. */
export interface RedriveFailure {
  readonly topic: string;
  readonly partition: number;
  readonly offset: bigint;
  readonly ceId: string;
  readonly reason: string;
}

export interface RedriveResult {
  /** Records handled and cleared, in the order they were parked. Includes records the inbox showed already handled. */
  readonly handled: number;
  /** Set when a record failed; it and the records behind it are still parked. */
  readonly failure?: RedriveFailure;
}

/** Compiles the registrations' schema checks, as `subscribe` does. */
export function resolveRedriveHandlers(registrations: readonly (HandlerRegistration | OutsideHandlerRegistration)[]): Map<string, ResolvedHandler> {
  const schemasByDir = new Map<string, Map<string, InstalledSchema>>();
  const resolved = new Map<string, ResolvedHandler>();
  for (const h of registrations) {
    const key = handlerKey(h.topic, h.type);
    if (resolved.has(key)) throw new Error(`two handlers for ${h.type} on ${h.topic}`);
    let installed = schemasByDir.get(h.schemas);
    if (installed === undefined) {
      installed = loadSchemas(h.schemas);
      schemasByDir.set(h.schemas, installed);
    }
    const schema = installed.get(h.type);
    if (schema === undefined) throw new Error(`no schema revision for ${h.type} under ${h.schemas}`);
    resolved.set(key, resolveRegistration(h, schema.problems));
  }
  return resolved;
}

/** The first parked record of the key, read without a transaction (the chassis tables hold no tenant rows). */
export async function readParkedHead(db: Db, subscriber: string, key: string): Promise<ParkedRow | undefined> {
  const r = await db.pool.query<Raw>(`${HEAD_SELECT} where subscriber = $1 and partition_key = $2 ${HEAD_ORDER}`, [subscriber, key]);
  return r.rows[0] === undefined ? undefined : rowOf(r.rows[0]);
}

/** The envelope of a parked row, from the headers stored when it was parked. */
export function envelopeOfParked(row: ParkedRow): Envelope {
  const read = readHeaders(toKafkaHeaders(row.headers), row.topic);
  if (!read.ok) throw new Error(`parked record at ${row.topic}/${row.partition}/${row.offset} has unreadable headers`);
  return read.envelope;
}

type Step = { readonly kind: "empty" } | { readonly kind: "changed" } | { readonly kind: "handled" } | { readonly kind: "refused"; readonly reason: string };

/**
 * Redrives one key (D-26, E7-C-3): its parked records are handled in the order they were parked, each in its own
 * transaction in the record's tenant under the per-key lock, so a consumer taking a new record of the key waits for the
 * record in hand and then parks behind what is left. Inbox first: a record that was in fact handled is only cleared.
 * Success writes the inbox row and deletes the parked row together. Stops at the first record that fails; it and those
 * behind it stay parked. A CLI only: no route calls this.
 */
export async function redrive(options: RedriveOptions): Promise<RedriveResult> {
  const { subscriber, key } = options;
  const db: Db = options.db;
  const handlers = resolveRedriveHandlers(options.handlers);
  let handled = 0;
  for (;;) {
    const head = await readParkedHead(db, subscriber, key);
    if (head === undefined) return { handled };
    const envelope = envelopeOfParked(head);
    const outside = handlers.get(handlerKey(head.topic, envelope.type))?.outside;
    if (outside !== undefined) {
      // An outsideTransaction record: the live path's session lock and commit, with the parked row as its Finish (D-24).
      const problems = handlers.get(handlerKey(head.topic, envelope.type))!.problems(head.body);
      if (problems.length > 0) return { handled, failure: { topic: head.topic, partition: head.partition, offset: head.offset, ceId: envelope.id, reason: `payload does not match the schema of ${envelope.type}: ${problems.join("; ")}` } };
      const message: ConsumedMessage = { topic: head.topic, partition: head.partition, offset: head.offset, key, envelope, data: head.body };
      const ran = await runOutside({ db, subscriber, partitionKey: key, envelope, message, handle: outside, finish: parkedFinish(subscriber, key, head), parkedHead: head });
      if (ran.kind === "handled" || ran.kind === "duplicate") handled += 1;
      else if (ran.kind === "failed" && isFinalRefusal(ran.failure)) {
        // D-11: a final refusal ends the record (skeleton review 03-04).
        await dropRefusedParked(db, subscriber, key, head, envelope);
        handled += 1;
      } else if (ran.kind === "failed") return { handled, failure: { topic: head.topic, partition: head.partition, offset: head.offset, ceId: envelope.id, reason: ran.failure instanceof Error ? ran.failure.message : String(ran.failure) } };
      else if (ran.kind === "behind") throw new Error("unreachable: a parked head is never behind");
      continue;
    }
    let started = false;
    let failure: string | undefined;
    let step: Step;
    try {
      step = await db.tx(messageContext(envelope), async (trx): Promise<Step> => {
        await keyLock(trx, subscriber, key);
        const current = await headIn(trx, subscriber, key);
        if (current === undefined || !samePosition(current, head)) return { kind: "changed" };
        if (await alreadyHandled(trx, subscriber, envelope.source, envelope.id)) {
          await deleteParked(trx, subscriber, key, head);
          return { kind: "handled" };
        }
        const handler = handlers.get(handlerKey(head.topic, envelope.type));
        if (handler === undefined) return { kind: "refused", reason: `${UNKNOWN_COMMAND_ERROR} ${envelope.type}` };
        const problems = handler.problems(head.body);
        if (problems.length > 0) return { kind: "refused", reason: `payload does not match the schema of ${envelope.type}: ${problems.join("; ")}` };
        const message: ConsumedMessage = { topic: head.topic, partition: head.partition, offset: head.offset, key, envelope, data: head.body };
        started = true;
        await handler.handle(trx, message);
        await recordHandled(trx, subscriber, envelope.source, envelope.id);
        await deleteParked(trx, subscriber, key, head);
        return { kind: "handled" };
      });
    } catch (error) {
      // A handler that threw rolled its transaction back, so the record is still parked; anything before it is the database.
      if (!started) throw error;
      if (isFinalRefusal(error)) {
        // D-11: a final refusal ends the record (skeleton review 03-04).
        await dropRefusedParked(db, subscriber, key, head, envelope);
        step = { kind: "handled" };
      } else {
        failure = error instanceof Error ? error.message : String(error);
        step = { kind: "refused", reason: failure };
      }
    }
    if (step.kind === "handled") handled += 1;
    else if (step.kind === "refused") return { handled, failure: { topic: head.topic, partition: head.partition, offset: head.offset, ceId: envelope.id, reason: step.reason } };
    else if (step.kind === "empty") return { handled };
  }
}
