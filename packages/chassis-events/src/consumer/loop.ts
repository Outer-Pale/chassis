import type { PlatformIndex } from "@outer-pale/chassis-core";
import type { Db, Trx } from "@outer-pale/chassis-db";
import type { Envelope } from "../envelope.js";
import { readHeaders } from "../headers.js";
import { countDelivery } from "./delivery.js";
import type { RecordPosition } from "./delivery.js";
import { alreadyHandled, clearDelivery, recordHandled } from "./inbox.js";
import { keyLock } from "./lock.js";
import { PARK_AT_DELIVERY, UNKNOWN_COMMAND_ERROR, isParked, parkInFreshTx, partitionKeyOf, writeParked } from "./park.js";
import type { ParkReason, ParkedRecord } from "./park.js";
import { messageContext } from "./message-context.js";
import { parseTopic, senderCheck } from "./checks.js";
import { EVENT_CODES } from "./codes.js";
import { isFinalRefusal } from "./final-refusal.js";
import { finishDelivery, runOutside } from "./outside-tx.js";
import type { OutsideHandler } from "./outside-tx.js";

/** One consumed record, as a handler sees it. */
export interface ConsumedMessage {
  readonly topic: string;
  readonly partition: number;
  readonly offset: bigint;
  readonly key: string | null;
  /** The validated `ce_*` headers. */
  readonly envelope: Envelope;
  /** The record body, parsed from JSON. */
  readonly data: unknown;
}

/** Runs inside the record's `db.tx`: its writes, `trx.publish` and the inbox row commit together or not at all. */
export type Handler = (trx: Trx, message: ConsumedMessage) => Promise<void>;

/** The part of a `@platformatic/kafka` message the loop reads. */
export interface RawRecord {
  readonly topic: string;
  readonly partition: number;
  readonly offset: bigint;
  readonly key?: Buffer | undefined;
  readonly value?: Buffer | undefined;
  readonly headers: Map<Buffer, Buffer | null | undefined>;
  commit(): void | Promise<void>;
}

/** A handler for one `ce_type` on one topic, with the directory of the sender's contract schemas (`<dir>/<ce_type>/<rev>.json`). */
export interface HandlerRegistration {
  readonly topic: string;
  readonly type: string;
  readonly handle: Handler;
  readonly schemas: string;
}

/** A registration with its schema checker ready. */
export interface ResolvedHandler {
  readonly handle: Handler;
  /** Set for a handler in `outsideTransaction` mode (then `handle` only fails; see outside-tx.ts). */
  readonly outside?: OutsideHandler;
  problems(payload: unknown): string[];
}

/** The key of a handler: handlers are chosen by (topic, type), never by type alone. */
export function handlerKey(topic: string, type: string): string {
  return `${topic}\u0000${type}`;
}

/** The steps of design checkpoint 4.2 the loop passes through, in order (test instrumentation). */
export type LoopStep = "delivery-count" | "sender" | "unknown-type" | "schema" | "inbox-read" | "handler";

export interface LoopLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface LoopDeps {
  readonly db: Db;
  readonly subscriber: string;
  readonly handlers: ReadonlyMap<string, ResolvedHandler>;
  /** The platform index, for the declared senders of `cmd.<me>` topics. */
  readonly platformIndex?: PlatformIndex;
  /** Test hook: called as each step starts. */
  readonly onStep?: (step: LoopStep) => void;
  readonly logger: LoopLogger;
  /** Waits `ms`; resolves early (false) when the loop is stopping. Injectable so tests need no real waiting. */
  readonly sleep: (ms: number) => Promise<boolean>;
  readonly retryDelayMs: number;
  /** Reports one exception for a record at its first park (chassis-core reporter, context kind `message`). */
  readonly report?: (error: unknown, event: string, envelope: Envelope) => void;
  readonly isStopping: () => boolean;
  /** Called after a record of this partition key was parked (first park or appended behind), so a retry gets scheduled. */
  readonly onParked?: (partitionKey: string) => void;
  /** Test hook: runs after the database commit and before the offset commit. A throw ends the loop with no offset commit. */
  readonly onAfterDbCommit?: (position: RecordPosition) => void | Promise<void>;
}

/** The loop was asked to stop while a record was held; nothing past that record was read or committed. */
export class StoppedError extends Error {
  constructor() {
    super("consumer stopped");
    this.name = "StoppedError";
  }
}

type Outcome = "handled" | "duplicate" | "dropped" | "skipped" | "parked";

/** Why the handler must not run for this record (steps 1b and 1c). */
interface Problem {
  readonly reason: "unknown-command" | "schema-invalid";
  readonly message: string;
}

/** What the handling transaction decided when it parked a record itself (no handler ran, so there was nothing to roll back). */
interface ParkedHere {
  readonly kind: "parked";
  readonly reason: ParkReason;
  readonly message: string;
}

/** The checks passed and the handler runs in `outsideTransaction` mode: no transaction is held while it works. */
interface RunOutside {
  readonly kind: "outside";
}

/** The per-delivery state of one record: the delivery count is taken once, however often the record is retried in place. */
interface DeliveryState {
  deliveries?: number;
}

const CODE_OF: Readonly<Record<ParkReason, string>> = {
  "handler-failed": EVENT_CODES.parked,
  "third-delivery": EVENT_CODES.parked,
  behind: EVENT_CODES.parked,
  "unknown-command": EVENT_CODES.unknownCommandParked,
  "schema-invalid": EVENT_CODES.schemaInvalidParked,
};

/** The longest wait between two tries to write a parked row, as a multiple of `retryDelayMs`, and in milliseconds. */
const PARK_BACKOFF_FACTOR_MAX = 32;
const PARK_BACKOFF_MS_MAX = 30_000;

/**
 * Steps 1 to 4 of design checkpoint 4.2 for one record. Throws when the record is held (a failure that is not the
 * handler's); a failing handler, an unknown command, a payload failing its schema, a third delivery and a record behind
 * a parked key are all parked here.
 */
async function attempt(deps: LoopDeps, record: RawRecord, state: DeliveryState): Promise<Outcome> {
  const where = { topic: record.topic, partition: record.partition, offset: String(record.offset) };
  const read = readHeaders(record.headers, record.topic);
  if (!read.ok) {
    // No tenant to count or clear a delivery under; ids and codes only, never the payload.
    deps.logger.warn("record dropped", { code: EVENT_CODES.invalidEnvelope, subscriber: deps.subscriber, ...where, missing: read.missing, invalid: read.invalid });
    return "dropped";
  }
  const envelope = read.envelope;
  const at: RecordPosition = { subscriber: deps.subscriber, topic: record.topic, partition: record.partition, offset: record.offset };
  const ids = { subscriber: deps.subscriber, ...where, ce_id: envelope.id, ce_source: envelope.source, ce_type: envelope.type };
  const clear = (): Promise<void> => deps.db.tx({ caller: { tenant: envelope.tenantid } }, (trx) => clearDelivery(trx, at));
  const partitionKey = partitionKeyOf(record, envelope);

  // Step 1: the delivery count, in its own committed transaction. Counted once per delivery from Kafka: a retry in
  // place after a database error is the same delivery, so it must not push a healthy record toward the third-delivery park.
  if (state.deliveries === undefined) {
    deps.onStep?.("delivery-count");
    state.deliveries = await countDelivery(deps.db, envelope.tenantid, at);
  }
  const deliveries = state.deliveries;

  // Step 1a: the sender and type check, before any handler, inbox or parking step.
  deps.onStep?.("sender");
  const sender = senderCheck(record.topic, envelope, deps.platformIndex);
  if (!sender.ok) {
    deps.logger.warn("record dropped", { code: sender.code, ...ids });
    await clear();
    return "dropped";
  }

  // Step 1b: a type this subscriber does not handle. An unknown event or audit type is skipped; an unknown command is parked.
  deps.onStep?.("unknown-type");
  const handler = deps.handlers.get(handlerKey(record.topic, envelope.type));
  let problem: Problem | undefined;
  let data: unknown = null;
  if (handler === undefined) {
    if (parseTopic(record.topic)?.kind !== "command") {
      deps.logger.warn("record skipped", { code: EVENT_CODES.unknownTypeSkipped, ...ids });
      await clear();
      return "skipped";
    }
    problem = { reason: "unknown-command", message: `${UNKNOWN_COMMAND_ERROR} ${envelope.type}` };
  } else {
    // Step 1c: the payload against the highest installed revision of its major.
    deps.onStep?.("schema");
    try {
      data = record.value === undefined || record.value.length === 0 ? null : (JSON.parse(record.value.toString("utf8")) as unknown);
      const problems = handler.problems(data);
      if (problems.length > 0) problem = { reason: "schema-invalid", message: `payload does not match the schema of ${envelope.type}: ${problems.join("; ")}` };
    } catch {
      problem = { reason: "schema-invalid", message: `payload of ${envelope.type} is not valid JSON` };
    }
  }
  const message: ConsumedMessage = { topic: record.topic, partition: record.partition, offset: record.offset, key: record.key?.toString("utf8") ?? null, envelope, data };
  const parkedRecord = (lastError: string): ParkedRecord => ({ record, envelope, at, partitionKey, deliveries, lastError });

  // Steps 2 to 4: one transaction in the record's tenant with the message context, under the key's lock.
  let handlerStarted = false;
  let failure: unknown;
  let outcome: Outcome | ParkedHere | RunOutside | undefined;
  try {
    outcome = await deps.db.tx(messageContext(envelope), async (trx): Promise<Outcome | ParkedHere | RunOutside> => {
      await keyLock(trx, deps.subscriber, partitionKey);
      deps.onStep?.("inbox-read");
      if (await alreadyHandled(trx, deps.subscriber, envelope.source, envelope.id)) {
        await clearDelivery(trx, at);
        return "duplicate";
      }
      // Step 2: a parked record of this key means later records of the key wait behind it, in order, without the handler.
      if (await isParked(trx, deps.subscriber, partitionKey)) {
        const text = "behind a parked record of the same key";
        await writeParked(trx, parkedRecord(text));
        return { kind: "parked", reason: "behind", message: text };
      }
      // P-8: a record on its third delivery with no outcome is parked without running the handler.
      if (deliveries >= PARK_AT_DELIVERY) {
        const text = `delivered ${deliveries} times without an outcome`;
        await writeParked(trx, parkedRecord(text));
        return { kind: "parked", reason: "third-delivery", message: text };
      }
      if (problem !== undefined) {
        await writeParked(trx, parkedRecord(problem.message));
        return { kind: "parked", reason: problem.reason, message: problem.message };
      }
      // outsideTransaction mode: the checks above are done; the handler runs after this transaction ends.
      if (handler!.outside !== undefined) return { kind: "outside" };
      deps.onStep?.("handler");
      handlerStarted = true;
      await handler!.handle(trx, message);
      await recordHandled(trx, deps.subscriber, envelope.source, envelope.id);
      await clearDelivery(trx, at);
      return "handled";
    });
  } catch (error) {
    // Anything before the handler started is a held failure (the database, not the record). From the handler on, the
    // transaction has rolled back and the record is parked in a fresh one.
    if (!handlerStarted) throw error;
    failure = error;
  }

  if (typeof outcome === "object" && outcome.kind === "outside") {
    deps.onStep?.("handler");
    const ran = await runOutside({ db: deps.db, subscriber: deps.subscriber, partitionKey, envelope, message, handle: handler!.outside!, finish: finishDelivery(at) });
    if (ran.kind === "handled" || ran.kind === "duplicate") return ran.kind;
    // The session lock is released here, so parking (which takes the key's transaction lock) cannot wait on itself.
    if (ran.kind === "behind") {
      const text = "behind a parked record of the same key";
      if (!(await parkWithRetry(deps, parkedRecord(text), ids))) return "duplicate";
      deps.logger.warn("record parked", { code: CODE_OF.behind, reason: "behind", ...ids });
      deps.onParked?.(partitionKey);
      return "parked";
    }
    if (ran.kind === "changed") throw new Error("unreachable: a live record has no parked head");
    failure = ran.failure;
  }

  // D-11: a marked refusal is final, from a transaction handler or an outsideTransaction one (skeleton review 03-04). The handler's transaction has rolled back; the inbox row goes in a fresh one, so a
  // redelivery is a duplicate. Nothing is parked and nothing is reported. Any other error keeps the park path.
  if (failure !== undefined && isFinalRefusal(failure)) {
    await deps.db.tx(messageContext(envelope), async (trx) => {
      await keyLock(trx, deps.subscriber, partitionKey);
      await recordHandled(trx, deps.subscriber, envelope.source, envelope.id);
      await clearDelivery(trx, at);
    });
    deps.logger.warn("record refused", { code: EVENT_CODES.finalRefusal, ...ids });
    return "dropped";
  }

  if (failure !== undefined) {
    const text = failure instanceof Error ? failure.message : String(failure);
    const parked = await parkWithRetry(deps, parkedRecord(text), ids);
    if (!parked) return "duplicate";
    deps.logger.warn("record parked", { code: CODE_OF["handler-failed"], reason: "handler-failed", ...ids });
    deps.report?.(failure, CODE_OF["handler-failed"], envelope);
    deps.onParked?.(partitionKey);
    return "parked";
  }
  if (typeof outcome === "string") return outcome;
  if (outcome!.kind !== "parked") throw new Error("unreachable outcome");
  deps.logger.warn("record parked", { code: CODE_OF[outcome!.reason], reason: outcome!.reason, ...ids });
  // One exception report at the first park of a record; a record appended behind another is not a new failure.
  if (outcome!.reason !== "behind") deps.report?.(new Error(outcome!.message), CODE_OF[outcome!.reason], envelope);
  deps.onParked?.(partitionKey);
  return "parked";
}

/**
 * Writes the parked row in a fresh transaction, and when that fails holds the record: nothing is read past it and no
 * offset is committed, so nothing is lost or reordered. Retries with a growing wait until it works or the consumer stops.
 * Returns false when the inbox shows the record was handled after all.
 */
async function parkWithRetry(deps: LoopDeps, parked: ParkedRecord, ids: Record<string, unknown>): Promise<boolean> {
  for (let n = 0; ; n += 1) {
    try {
      return await parkInFreshTx(deps.db, parked);
    } catch (error) {
      if (deps.isStopping()) throw new StoppedError();
      deps.logger.error("parking failed; holding the record", { code: EVENT_CODES.parkingFailed, ...ids, error: error instanceof Error ? error.message : String(error) });
      const wait = Math.min(deps.retryDelayMs * Math.min(2 ** n, PARK_BACKOFF_FACTOR_MAX), PARK_BACKOFF_MS_MAX);
      if (!(await deps.sleep(wait))) throw new StoppedError();
    }
  }
}

/**
 * Handle one record and commit its offset (D-24). The loop is serial and `@platformatic/kafka` has no seek and no
 * per-partition pause, so the D-24 invariant is kept by holding: a record whose failure is not its own (the database
 * is down) is retried in place, a failing record is parked, and when parking itself fails the record is held and parking
 * retried. Nothing past an unresolved record is read and no offset is committed past it. The offset is committed only after the database
 * transaction has committed; a crash between the two redelivers the record and the inbox absorbs it.
 */
export async function handleRecord(deps: LoopDeps, record: RawRecord): Promise<void> {
  const state: DeliveryState = {};
  for (;;) {
    try {
      await attempt(deps, record, state);
      break;
    } catch (error) {
      if (deps.isStopping()) throw new StoppedError();
      deps.logger.error("record failed; retrying in place", { topic: record.topic, partition: record.partition, offset: String(record.offset), error: error instanceof Error ? error.message : String(error) });
      if (!(await deps.sleep(deps.retryDelayMs))) throw new StoppedError();
    }
  }
  await deps.onAfterDbCommit?.({ subscriber: deps.subscriber, topic: record.topic, partition: record.partition, offset: record.offset });
  await record.commit();
}
