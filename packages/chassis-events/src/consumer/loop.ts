import type { PlatformIndex } from "@outer-pale/chassis-core";
import type { Db, Trx } from "@outer-pale/chassis-db";
import type { Envelope } from "../envelope.js";
import { readHeaders } from "../headers.js";
import { countDelivery } from "./delivery.js";
import type { RecordPosition } from "./delivery.js";
import { alreadyHandled, clearDelivery, recordHandled } from "./inbox.js";
import { messageContext } from "./message-context.js";
import { parseTopic, senderCheck } from "./checks.js";
import { EVENT_CODES } from "./codes.js";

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
  readonly headers: Map<Buffer, Buffer>;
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
  readonly isStopping: () => boolean;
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

type Outcome = "handled" | "duplicate" | "dropped" | "skipped";

/** Steps 1, 1a, 1b, 1c, 3 and 4 for one record (step 2 and parking arrive in 04-18). Throws when the record is held. */
async function attempt(deps: LoopDeps, record: RawRecord): Promise<Outcome> {
  const where = { topic: record.topic, partition: record.partition, offset: String(record.offset) };
  const read = readHeaders(record.headers);
  if (!read.ok) {
    // No tenant to count or clear a delivery under; ids and codes only, never the payload.
    deps.logger.warn("record dropped", { code: EVENT_CODES.invalidEnvelope, subscriber: deps.subscriber, ...where, missing: read.missing, invalid: read.invalid });
    return "dropped";
  }
  const envelope = read.envelope;
  const at: RecordPosition = { subscriber: deps.subscriber, topic: record.topic, partition: record.partition, offset: record.offset };
  const ids = { subscriber: deps.subscriber, ...where, ce_id: envelope.id, ce_source: envelope.source, ce_type: envelope.type };
  const clear = (): Promise<void> => deps.db.tx({ caller: { tenant: envelope.tenantid } }, (trx) => clearDelivery(trx, at));

  // Step 1: the delivery count, in its own committed transaction.
  deps.onStep?.("delivery-count");
  await countDelivery(deps.db, envelope.tenantid, at);

  // Step 1a: the sender and type check, before any handler, inbox or parking step.
  deps.onStep?.("sender");
  const sender = senderCheck(record.topic, envelope, deps.platformIndex);
  if (!sender.ok) {
    deps.logger.warn("record dropped", { code: sender.code, ...ids });
    await clear();
    return "dropped";
  }

  // Step 1b: a type this subscriber does not handle.
  deps.onStep?.("unknown-type");
  const handler = deps.handlers.get(handlerKey(record.topic, envelope.type));
  if (handler === undefined) {
    // An unknown command stays held (04-18 parks it); an unknown event or audit type is skipped.
    if (parseTopic(record.topic)?.kind === "command") throw new Error(`no handler for command type ${envelope.type}`);
    deps.logger.warn("record skipped", { code: EVENT_CODES.unknownTypeSkipped, ...ids });
    await clear();
    return "skipped";
  }

  // Step 1c: the payload against the highest installed revision of its major. Held here; 04-18 parks it.
  deps.onStep?.("schema");
  const data: unknown = record.value === undefined || record.value.length === 0 ? null : JSON.parse(record.value.toString("utf8"));
  const problems = handler.problems(data);
  if (problems.length > 0) throw new Error(`payload does not match the schema of ${envelope.type}: ${problems.join("; ")}`);
  const message: ConsumedMessage = { topic: record.topic, partition: record.partition, offset: record.offset, key: record.key?.toString("utf8") ?? null, envelope, data };

  // Steps 3 and 4: one transaction in the record's tenant with the message context.
  return deps.db.tx(messageContext(envelope), async (trx): Promise<Outcome> => {
    deps.onStep?.("inbox-read");
    if (await alreadyHandled(trx, deps.subscriber, envelope.source, envelope.id)) {
      await clearDelivery(trx, at);
      return "duplicate";
    }
    deps.onStep?.("handler");
    await handler.handle(trx, message);
    await recordHandled(trx, deps.subscriber, envelope.source, envelope.id);
    await clearDelivery(trx, at);
    return "handled";
  });
}

/**
 * Handle one record and commit its offset (D-24). A failing record is retried in place and is never skipped: the loop
 * is serial and `@platformatic/kafka` has no seek and no per-partition pause, so nothing past an unresolved record is
 * read, and no offset is committed past it (parking arrives in 04-18). The offset is committed only after the database
 * transaction has committed; a crash between the two redelivers the record and the inbox absorbs it.
 */
export async function handleRecord(deps: LoopDeps, record: RawRecord): Promise<void> {
  for (;;) {
    try {
      await attempt(deps, record);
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
