import type { Db, Trx } from "@outer-pale/chassis-db";
import type { Envelope } from "../envelope.js";
import { readHeaders } from "../headers.js";
import { countDelivery } from "./delivery.js";
import type { RecordPosition } from "./delivery.js";
import { alreadyHandled, clearDelivery, recordHandled } from "./inbox.js";
import { messageContext } from "./message-context.js";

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

export interface LoopLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface LoopDeps {
  readonly db: Db;
  readonly subscriber: string;
  readonly handlers: Readonly<Record<string, Handler>>;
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

type Outcome = "handled" | "duplicate" | "unhandled-type";

/** Steps 1, 3 and 4 for one record (the checks of steps 1a to 2 arrive in 04-15 and 04-18). Throws when the record fails. */
async function attempt(deps: LoopDeps, record: RawRecord): Promise<Outcome> {
  const read = readHeaders(record.headers);
  if (!read.ok) throw new Error(`unreadable envelope: missing [${read.missing.join(", ")}], invalid [${read.invalid.join(", ")}]`);
  const envelope = read.envelope;
  const at: RecordPosition = { subscriber: deps.subscriber, topic: record.topic, partition: record.partition, offset: record.offset };

  // Step 1: the delivery count, in its own committed transaction.
  await countDelivery(deps.db, envelope.tenantid, at);

  const handler = deps.handlers[envelope.type];
  const data: unknown = record.value === undefined || record.value.length === 0 ? null : JSON.parse(record.value.toString("utf8"));
  const message: ConsumedMessage = { topic: record.topic, partition: record.partition, offset: record.offset, key: record.key?.toString("utf8") ?? null, envelope, data };

  // Steps 3 and 4: one transaction in the record's tenant with the message context.
  return deps.db.tx(messageContext(envelope), async (trx): Promise<Outcome> => {
    if (await alreadyHandled(trx, deps.subscriber, envelope.source, envelope.id)) {
      await clearDelivery(trx, at);
      return "duplicate";
    }
    if (handler === undefined) {
      // Unknown types are classified in 04-15; until then they are acknowledged without an effect.
      await clearDelivery(trx, at);
      return "unhandled-type";
    }
    await handler(trx, message);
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
      const outcome = await attempt(deps, record);
      if (outcome === "unhandled-type") deps.logger.warn("record has no handler for its type; acknowledged", { topic: record.topic, partition: record.partition, offset: String(record.offset) });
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
