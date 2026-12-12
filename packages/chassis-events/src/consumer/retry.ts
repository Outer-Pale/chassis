import { sql } from "kysely";
import type { Db, Trx } from "@outer-pale/chassis-db";
import type { Envelope } from "../envelope.js";
import { readHeaders, toKafkaHeaders } from "../headers.js";
import { EVENT_CODES } from "./codes.js";
import { recordHandled, alreadyHandled } from "./inbox.js";
import { keyLock } from "./lock.js";
import { handlerKey } from "./loop.js";
import type { ConsumedMessage, LoopLogger, ResolvedHandler } from "./loop.js";
import type { OutsideHandler } from "./outside-tx.js";
import { messageContext } from "./message-context.js";
import { parkedFinish, runOutside } from "./outside-tx.js";
import { isFinalRefusal } from "./final-refusal.js";
import { UNKNOWN_COMMAND_ERROR, errorText } from "./park.js";

/** The waits before each retry of a parked key: after the first park, then after each failed retry (D-26, E7-C-2). */
export const RETRY_SCHEDULE_MS: readonly number[] = Object.freeze([1_000, 5_000, 30_000, 120_000]);

/** Five attempts in all: the one that parked the record and one per wait in {@link RETRY_SCHEDULE_MS}. Counted in `chassis_parked.attempts`. */
export const MAX_ATTEMPTS = RETRY_SCHEDULE_MS.length + 1;

/** Each wait is multiplied by a random factor between 1 - this and 1 + this, so keys parked together do not retry together. */
export const RETRY_JITTER = 0.2;

/** How long to wait before looking again when the database, not the record, was the problem. Not counted as an attempt. */
const DATABASE_RETRY_MS = 5_000;

/** A timer source. A test passes its own, so the schedule runs without real waiting. */
export interface RetryClock {
  /** Calls `run` once after `ms`. Returns a function that cancels it. */
  setTimer(run: () => void, ms: number): () => void;
}

/** Test seams for the retry schedule. */
export interface RetryOptions {
  /** Default: `setTimeout` (unref'd). */
  clock?: RetryClock;
  /** Returns a number in [0, 1). Default: `Math.random`. */
  random?: () => number;
}

export const realClock: RetryClock = {
  setTimer(run, ms) {
    const timer = setTimeout(run, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

export interface Retrier {
  /** A record of this partition key was parked: make sure the key has a retry scheduled. */
  notifyParked(partitionKey: string): void;
  /** Retries keys parked as an unknown command type now (P-11) and schedules the others. Resolves when those retries are done. */
  start(): Promise<void>;
  /** Cancels every timer and waits for the attempts in hand. */
  stop(): Promise<void>;
}

export interface RetrierDeps {
  readonly db: Db;
  readonly subscriber: string;
  readonly handlers: ReadonlyMap<string, ResolvedHandler>;
  readonly logger: LoopLogger;
  /** The exception report of the loop. Called once per key at exhaustion; never per retry (C0024 R-1). */
  readonly report?: (error: unknown, event: string, envelope: Envelope) => void;
  readonly clock: RetryClock;
  readonly random: () => number;
}

export interface ParkedRow {
  readonly topic: string;
  readonly partition: number;
  readonly offset: bigint;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly attempts: number;
  readonly lastError: string | null;
}

export const HEAD_SELECT = "select topic, kafka_partition, kafka_offset, headers, body, attempts, last_error from chassis_parked";
/** The parked records of one key are handled in the order they were parked, which for one key is offset order. */
export const HEAD_ORDER = "order by parked_at, kafka_partition, kafka_offset limit 1";

type Attempt =
  | { readonly kind: "empty" }
  | { readonly kind: "changed" }
  | { readonly kind: "handled" }
  | { readonly kind: "failed"; readonly attempts: number };

export interface Raw {
  topic: string;
  kafka_partition: number;
  kafka_offset: string;
  headers: Record<string, string>;
  body: unknown;
  attempts: number;
  last_error: string | null;
}

export const rowOf = (r: Raw): ParkedRow => ({ topic: r.topic, partition: r.kafka_partition, offset: BigInt(r.kafka_offset), headers: r.headers, body: r.body, attempts: r.attempts, lastError: r.last_error });

export const samePosition = (a: ParkedRow, b: ParkedRow): boolean => a.topic === b.topic && a.partition === b.partition && a.offset === b.offset;

export async function headIn(trx: Trx, subscriber: string, key: string): Promise<ParkedRow | undefined> {
  const r = await sql<Raw>`${sql.raw(HEAD_SELECT)} where subscriber = ${subscriber} and partition_key = ${key} ${sql.raw(HEAD_ORDER)}`.execute(trx);
  return r.rows[0] === undefined ? undefined : rowOf(r.rows[0]);
}

export async function deleteParked(trx: Trx, subscriber: string, key: string, row: ParkedRow): Promise<void> {
  await sql`delete from chassis_parked where subscriber = ${subscriber} and partition_key = ${key} and topic = ${row.topic} and kafka_partition = ${row.partition} and kafka_offset = ${row.offset.toString()}`.execute(trx);
}

/**
 * D-11 on the parked paths (skeleton review 03-04): a handler's final refusal ends the record. Its inbox row goes in and
 * its parked row goes, in one transaction under the key lock; nothing is counted as a failure and nothing is reported.
 */
export async function dropRefusedParked(db: Db, subscriber: string, key: string, row: ParkedRow, envelope: Envelope): Promise<void> {
  await db.tx(messageContext(envelope), async (trx) => {
    await keyLock(trx, subscriber, key);
    const current = await headIn(trx, subscriber, key);
    if (current === undefined || !samePosition(current, row)) return;
    await recordHandled(trx, subscriber, envelope.source, envelope.id);
    await deleteParked(trx, subscriber, key, row);
  });
}

/** The wait before the retry that follows attempt number `attempts` (1-based). */
export function waitAfter(attempts: number): number {
  return RETRY_SCHEDULE_MS[Math.min(Math.max(attempts, 1), RETRY_SCHEDULE_MS.length) - 1]!;
}

/** A wait with its jitter: the base multiplied by 1 + (2r - 1) x 0.2. */
export function jittered(baseMs: number, random: () => number): number {
  return Math.round(baseMs * (1 + (random() * 2 - 1) * RETRY_JITTER));
}

/**
 * Retries parked keys on a timer, outside the Kafka loop (D-26). One attempt is one transaction in the record's tenant
 * under the per-key lock: inbox first (a record already handled is just cleared), then the handler; success writes the
 * inbox row, deletes the parked row and moves on to the key's next parked record. Each attempt is counted in `attempts`
 * in its own transaction before it runs; a failure records its error and schedules the next wait; the fifth failure makes
 * the one extra exception report and leaves the key parked for redrive. Retries make no report of their own.
 */
export function createRetrier(deps: RetrierDeps): Retrier {
  const { db, subscriber } = deps;
  const timers = new Map<string, () => void>();
  const running = new Set<string>();
  const ensuring = new Set<string>();
  const inflight = new Set<Promise<void>>();
  let stopped = false;

  const track = (p: Promise<void>): void => {
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
  };

  // Reads of the chassis tables, which hold no tenant rows, need no transaction and no tenant: straight from the pool.
  const readHead = async (key: string): Promise<ParkedRow | undefined> => {
    const r = await db.pool.query<Raw>(`${HEAD_SELECT} where subscriber = $1 and partition_key = $2 ${HEAD_ORDER}`, [subscriber, key]);
    return r.rows[0] === undefined ? undefined : rowOf(r.rows[0]);
  };

  function schedule(key: string, ms: number): void {
    if (stopped) return;
    timers.get(key)?.();
    const cancel = deps.clock.setTimer(() => {
      timers.delete(key);
      track(drain(key));
    }, ms);
    timers.set(key, cancel);
  }

  /**
   * Counts an attempt in its own transaction under the key lock, BEFORE it runs (design-checkpoint 4.2 step 1, R8-1), so
   * an attempt that kills the process is still counted and a crash loop ends at five. Undefined when the row is gone.
   */
  async function countAttempt(envelope: Envelope, key: string, row: ParkedRow): Promise<number | undefined> {
    return db.tx(messageContext(envelope), async (trx) => {
      await keyLock(trx, subscriber, key);
      const r = await sql<{ attempts: number }>`
        update chassis_parked set attempts = attempts + 1
        where subscriber = ${subscriber} and partition_key = ${key} and topic = ${row.topic} and kafka_partition = ${row.partition} and kafka_offset = ${row.offset.toString()}
        returning attempts`.execute(trx);
      return r.rows[0]?.attempts;
    });
  }

  /** Records a counted attempt's error. False when the row is gone (redriven meanwhile). */
  async function noteFailure(envelope: Envelope, key: string, row: ParkedRow, text: string): Promise<boolean> {
    return db.tx(messageContext(envelope), async (trx) => {
      await keyLock(trx, subscriber, key);
      const r = await sql`
        update chassis_parked set last_error = ${errorText(text)}
        where subscriber = ${subscriber} and partition_key = ${key} and topic = ${row.topic} and kafka_partition = ${row.partition} and kafka_offset = ${row.offset.toString()}`.execute(trx);
      return Number(r.numAffectedRows ?? 0n) > 0;
    });
  }

  /** One attempt on the first parked record of a key. Throws when the failure is the database's, not the record's. */
  async function attemptHead(key: string): Promise<Attempt> {
    const head = await readHead(key);
    if (head === undefined) return { kind: "empty" };
    const read = readHeaders(toKafkaHeaders(head.headers), head.topic);
    if (!read.ok) throw new Error(`parked record at ${head.topic}/${head.partition}/${head.offset} has unreadable headers`);
    const envelope = read.envelope;
    const attempts = await countAttempt(envelope, key, head);
    if (attempts === undefined) return { kind: "changed" };
    const resolved = deps.handlers.get(handlerKey(head.topic, envelope.type));
    if (resolved?.outside !== undefined) return attemptOutside(key, head, envelope, resolved, resolved.outside, attempts);
    let started = false;
    let cause: unknown;
    let result: Attempt | { readonly kind: "no-handler" | "invalid"; readonly text: string } | undefined;
    try {
      result = await db.tx(messageContext(envelope), async (trx) => {
        await keyLock(trx, subscriber, key);
        const current = await headIn(trx, subscriber, key);
        if (current === undefined || !samePosition(current, head)) return { kind: "changed" } as const;
        // The inbox first: a record that was in fact handled is cleared, not run again.
        if (await alreadyHandled(trx, subscriber, envelope.source, envelope.id)) {
          await deleteParked(trx, subscriber, key, head);
          return { kind: "handled" } as const;
        }
        const handler = deps.handlers.get(handlerKey(head.topic, envelope.type));
        if (handler === undefined) return { kind: "no-handler", text: `${UNKNOWN_COMMAND_ERROR} ${envelope.type}` } as const;
        const problems = handler.problems(head.body);
        if (problems.length > 0) return { kind: "invalid", text: `payload does not match the schema of ${envelope.type}: ${problems.join("; ")}` } as const;
        const message: ConsumedMessage = { topic: head.topic, partition: head.partition, offset: head.offset, key, envelope, data: head.body };
        started = true;
        await handler.handle(trx, message);
        await recordHandled(trx, subscriber, envelope.source, envelope.id);
        await deleteParked(trx, subscriber, key, head);
        return { kind: "handled" } as const;
      });
    } catch (error) {
      // Before the handler started this is the database (down, lock timeout): thrown, and retried after a wait (the attempt
      // stays counted). After, the transaction has rolled back.
      if (!started) throw error;
      cause = error;
    }
    let text: string | undefined;
    if (cause !== undefined) text = cause instanceof Error ? cause.message : String(cause);
    else if (result?.kind === "no-handler" || result?.kind === "invalid") text = result.text;
    if (text === undefined) return result as Attempt;
    return recordFailure(envelope, key, head, text, cause, attempts);
  }

  /** An outsideTransaction record: the same session lock and commit as the live path, with the parked row as its Finish (D-24). */
  async function attemptOutside(key: string, head: ParkedRow, envelope: Envelope, handler: ResolvedHandler, outside: OutsideHandler, attempts: number): Promise<Attempt> {
    const problems = handler.problems(head.body);
    if (problems.length > 0) return recordFailure(envelope, key, head, `payload does not match the schema of ${envelope.type}: ${problems.join("; ")}`, undefined, attempts);
    const message: ConsumedMessage = { topic: head.topic, partition: head.partition, offset: head.offset, key, envelope, data: head.body };
    // A database error here is thrown, like the transaction path before its handler starts: not an attempt.
    const ran = await runOutside({ db, subscriber, partitionKey: key, envelope, message, handle: outside, finish: parkedFinish(subscriber, key, head), parkedHead: head });
    if (ran.kind === "handled" || ran.kind === "duplicate") return { kind: "handled" };
    if (ran.kind !== "failed") return { kind: "changed" };
    const cause = ran.failure;
    return recordFailure(envelope, key, head, cause instanceof Error ? cause.message : String(cause), cause, attempts);
  }

  /** Records a failed attempt (already counted), logs it and, at the fifth, makes the one exhaustion report. A final refusal ends the record instead. */
  async function recordFailure(envelope: Envelope, key: string, head: ParkedRow, text: string, cause: unknown, attempts: number): Promise<Attempt> {
    if (cause !== undefined && isFinalRefusal(cause)) {
      await dropRefusedParked(db, subscriber, key, head, envelope);
      deps.logger.warn("record refused", { code: EVENT_CODES.finalRefusal, subscriber, key, topic: head.topic, partition: head.partition, offset: String(head.offset), ce_id: envelope.id });
      return { kind: "handled" };
    }
    if (!(await noteFailure(envelope, key, head, text))) return { kind: "changed" };
    deps.logger.warn("parked record retried and failed", { subscriber, key, topic: head.topic, partition: head.partition, offset: String(head.offset), attempts, ce_id: envelope.id });
    // At or past the fifth: an attempt counted before a database error had no handler run, so the count can step past five.
    // The first failure there reports; drain schedules no further retry after it.
    if (attempts >= MAX_ATTEMPTS) {
      deps.logger.warn("parked record out of retries", { code: EVENT_CODES.parkedExhausted, subscriber, key, topic: head.topic, partition: head.partition, offset: String(head.offset), attempts, ce_id: envelope.id });
      deps.report?.(cause ?? new Error(text), EVENT_CODES.parkedExhausted, envelope);
    }
    return { kind: "failed", attempts };
  }

  /** Works through a key's parked records in order until one fails or none are left. */
  async function drain(key: string): Promise<void> {
    if (stopped || running.has(key)) return;
    running.add(key);
    try {
      for (;;) {
        if (stopped) return;
        let result: Attempt;
        try {
          result = await attemptHead(key);
        } catch (error) {
          deps.logger.error("retry of a parked key failed before its handler", { subscriber, key, error: error instanceof Error ? error.message : String(error) });
          schedule(key, jittered(DATABASE_RETRY_MS, deps.random));
          return;
        }
        if (result.kind === "empty") return;
        if (result.kind === "failed") {
          if (result.attempts < MAX_ATTEMPTS) schedule(key, jittered(waitAfter(result.attempts), deps.random));
          return;
        }
      }
    } finally {
      running.delete(key);
    }
  }

  /** Schedules the key's next retry unless one is already scheduled, running or being scheduled. A key out of attempts gets none. */
  async function ensure(key: string): Promise<void> {
    if (stopped || timers.has(key) || running.has(key) || ensuring.has(key)) return;
    ensuring.add(key);
    try {
      const head = await readHead(key);
      if (head === undefined) return;
      if (head.attempts >= MAX_ATTEMPTS) {
        // Reported again at each start: the count is taken before an attempt, so a crash or a database error on the fifth
        // leaves a key out of attempts that no failure ever reported.
        const read = readHeaders(toKafkaHeaders(head.headers), head.topic);
        const text = head.lastError ?? "out of retries";
        deps.logger.warn("parked record out of retries", { code: EVENT_CODES.parkedExhausted, subscriber, key, topic: head.topic, partition: head.partition, offset: String(head.offset), attempts: head.attempts });
        if (read.ok) deps.report?.(new Error(text), EVENT_CODES.parkedExhausted, read.envelope);
        return;
      }
      if (stopped || timers.has(key) || running.has(key)) return;
      schedule(key, jittered(waitAfter(head.attempts), deps.random));
    } finally {
      ensuring.delete(key);
    }
  }

  /** Every parked key of this subscriber: unknown-type keys are retried now, the rest are scheduled. */
  async function scan(): Promise<void> {
    let keys: string[];
    try {
      const r = await db.pool.query<{ partition_key: string }>("select distinct partition_key from chassis_parked where subscriber = $1", [subscriber]);
      keys = r.rows.map((row) => row.partition_key);
    } catch (error) {
      deps.logger.error("scan for parked keys failed", { subscriber, error: error instanceof Error ? error.message : String(error) });
      if (!stopped) deps.clock.setTimer(() => track(scan()), jittered(DATABASE_RETRY_MS, deps.random));
      return;
    }
    for (const key of keys) {
      if (stopped) return;
      try {
        const head = await readHead(key);
        if (head === undefined) continue;
        if (head.lastError?.startsWith(UNKNOWN_COMMAND_ERROR) === true) await drain(key);
        else await ensure(key);
      } catch (error) {
        deps.logger.error("start-up retry of a parked key failed", { subscriber, key, error: error instanceof Error ? error.message : String(error) });
        schedule(key, jittered(DATABASE_RETRY_MS, deps.random));
      }
    }
  }

  return {
    notifyParked(key) {
      track(
        ensure(key).catch((error: unknown) => {
          deps.logger.error("could not schedule a retry for a parked key", { subscriber, key, error: error instanceof Error ? error.message : String(error) });
          schedule(key, jittered(DATABASE_RETRY_MS, deps.random));
        }),
      );
    },
    start: scan,
    async stop() {
      stopped = true;
      for (const cancel of timers.values()) cancel();
      timers.clear();
      await Promise.all([...inflight]);
    },
  };
}
