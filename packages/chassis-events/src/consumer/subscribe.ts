import { Consumer, MessagesStreamModes } from "@platformatic/kafka";
import { reportException } from "@outer-pale/chassis-core";
import type { ChassisLogger, PlatformIndex } from "@outer-pale/chassis-core";
import type { Db } from "@outer-pale/chassis-db";
import type { Envelope } from "../envelope.js";
import { kafkaOptions } from "../kafka.js";
import { parseTopic } from "./checks.js";
import { StoppedError, handleRecord, handlerKey } from "./loop.js";
import type { HandlerRegistration, LoopLogger, LoopStep, RawRecord, ResolvedHandler } from "./loop.js";
import { resolveRegistration } from "./outside-tx.js";
import type { OutsideHandlerRegistration } from "./outside-tx.js";
import { loadSchemas } from "./schemas.js";
import type { InstalledSchema } from "./schemas.js";
import type { RecordPosition } from "./delivery.js";
import { observeParked } from "./metrics.js";
import { withRecordSpan } from "./trace.js";
import { createRetrier, realClock } from "./retry.js";
import type { RetryOptions } from "./retry.js";

export type { ConsumedMessage, Handler, HandlerRegistration } from "./loop.js";
export type { CommitAudit, OutsideCommit, OutsideHandler, OutsideHandlerRegistration, OutsideInput } from "./outside-tx.js";

/** How to reach Kafka. Without `username` the connection is PLAINTEXT (tests); with it, SCRAM-SHA-512 (D-08). */
export interface SubscribeKafka {
  brokers: string[];
  username?: string;
  password?: string;
  clientId?: string;
}

export interface SubscribeOptions {
  // D-25: any table type, so a service passes its typed Db<DB> with no cast.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: Db<any>;
  /** The subscriber name: the Kafka group id and the key of the inbox, delivery and parked rows (D-20). */
  subscriber: string;
  topics: string[];
  /**
   * Handlers, chosen by (topic, type). Each names the directory of the sender's contract schemas
   * (`<dir>/<ce_type>/<rev>.json`); a record is checked against the highest revision of its type before it is handled.
   */
  handlers: (HandlerRegistration | OutsideHandlerRegistration)[];
  /** The platform index: required when `topics` has a `cmd.` topic, for its declared senders. */
  platformIndex?: PlatformIndex;
  kafka: SubscribeKafka;
  logger?: LoopLogger;
  /**
   * Where the one exception report of a first park goes (chassis-core reporter, context kind `message`). Without it a
   * parked record is only logged with its `chassis.events.*` code.
   */
  reportLogger?: ChassisLogger;
  /** How long a failing record waits before it is tried again. Default 1000 ms. */
  retryDelayMs?: number;
  /** The clock and random source of the retry schedule for parked keys (1 s, 5 s, 30 s, 2 min, with jitter). Defaults are real; tests inject their own. */
  retries?: RetryOptions;
}

export interface Subscription {
  /** Join the group and start consuming. Resolves once the stream is open. */
  start(): Promise<void>;
  /** Stop after the record in hand; leaves the group. */
  stop(): Promise<void>;
  /** Resolves when the loop has ended (stopped, or ended by an error). */
  readonly closed: Promise<void>;
}

/** Hooks the tests use; not part of the package's public API. */
export interface SubscribeTestHooks {
  onAfterDbCommit?: (position: RecordPosition) => void | Promise<void>;
  sleep?: (ms: number) => Promise<boolean>;
  onStep?: (step: LoopStep) => void;
  /** Consumer group timings, so a test can hold a record for longer than the session timeout in seconds, not minutes. */
  sessionTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  /** Called once with the Kafka consumer, for its `consumer:heartbeat:end` and `consumer:group:*` events. */
  onConsumer?: (consumer: Consumer) => void;
}

/** Checks the options and compiles the handlers' schemas. Throws on anything that could never work. */
function resolveHandlers(options: SubscribeOptions): Map<string, ResolvedHandler> {
  for (const topic of options.topics) {
    const form = parseTopic(topic);
    if (form === undefined) throw new Error(`topic "${topic}" is not ev.<service>.<aggregate>, audit.<service> or cmd.<target>`);
    if (form.kind === "command" && options.platformIndex === undefined) {
      throw new Error(`subscribing to ${topic} needs the platform index (platformIndex) for its declared senders`);
    }
  }
  const schemasByDir = new Map<string, Map<string, InstalledSchema>>();
  const resolved = new Map<string, ResolvedHandler>();
  for (const h of options.handlers) {
    if (!options.topics.includes(h.topic)) throw new Error(`handler for ${h.type} names topic ${h.topic}, which is not subscribed`);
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

const noopLogger: LoopLogger = { warn: () => undefined, error: () => undefined };

/**
 * One serial consumer for one subscriber: autocommit off, group id = subscriber, every record awaited fully before
 * the next is read (E7-C-10, D-24). Reads every partition of its topics; per-partition concurrency waits for load
 * evidence (OQ-9).
 */
export function subscribe(options: SubscribeOptions): Subscription {
  return subscribeWith(options, {});
}

/** {@link subscribe} with the test hooks. Not exported from the package index. */
export function subscribeWith(options: SubscribeOptions, hooks: SubscribeTestHooks): Subscription {
  const logger = options.logger ?? noopLogger;
  const handlers = resolveHandlers(options);
  const clientId = options.kafka.clientId ?? options.subscriber;
  const connection =
    options.kafka.username === undefined
      ? { clientId, bootstrapBrokers: options.kafka.brokers }
      : kafkaOptions({ brokers: options.kafka.brokers, username: options.kafka.username, password: options.kafka.password ?? "", clientId });
  const consumer = new Consumer({ ...connection, groupId: options.subscriber });
  hooks.onConsumer?.(consumer);
  const reportLogger = options.reportLogger;
  const report =
    reportLogger === undefined
      ? undefined
      : (error: unknown, event: string, envelope: Envelope): void =>
          reportException(reportLogger, error, { event, contextKind: "message", tenant: envelope.tenantid, correlationId: envelope.correlationid });
  const retrier = createRetrier({
    db: options.db,
    subscriber: options.subscriber,
    handlers,
    logger,
    ...(report === undefined ? {} : { report }),
    clock: options.retries?.clock ?? realClock,
    random: options.retries?.random ?? Math.random,
  });
  let unobserve: (() => void) | undefined;

  let stopping = false;
  let wake: (() => void) | undefined;
  const sleep =
    hooks.sleep ??
    ((ms: number): Promise<boolean> =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(!stopping), ms);
        wake = () => {
          clearTimeout(timer);
          resolve(false);
        };
      }));

  let stream: Awaited<ReturnType<typeof consumer.consume>> | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const run = async (): Promise<void> => {
    try {
      for await (const message of stream!) {
        const raw = message as unknown as RawRecord;
        await withRecordSpan(options.subscriber, raw, () =>
          handleRecord(
          {
            db: options.db,
            subscriber: options.subscriber,
            handlers,
            ...(options.platformIndex === undefined ? {} : { platformIndex: options.platformIndex }),
            ...(hooks.onStep === undefined ? {} : { onStep: hooks.onStep }),
            logger,
            sleep,
            retryDelayMs: options.retryDelayMs ?? 1000,
            ...(report === undefined ? {} : { report }),
            onParked: (key: string) => retrier.notifyParked(key),
            isStopping: () => stopping,
            ...(hooks.onAfterDbCommit === undefined ? {} : { onAfterDbCommit: hooks.onAfterDbCommit }),
          },
          raw,
          ),
        );
        if (stopping) break;
      }
    } catch (error) {
      if (!(error instanceof StoppedError)) logger.error("consumer loop ended", { error: error instanceof Error ? error.message : String(error) });
    } finally {
      try {
        await stream?.close();
        await consumer.close(true);
      } catch {
        // already closed
      }
      resolveClosed();
    }
  };

  return {
    closed,
    async start() {
      try {
        stream = await consumer.consume({
          autocommit: false,
          mode: MessagesStreamModes.COMMITTED,
          fallbackMode: "earliest",
          topics: options.topics,
          sessionTimeout: hooks.sessionTimeoutMs ?? 30_000,
          heartbeatInterval: hooks.heartbeatIntervalMs ?? 3_000,
        });
      } catch (error) {
        // Nothing is running, so `stop()` has nothing to wait for: free the client here, so a caller retrying does not leak one per try.
        await consumer.close(true).catch(() => undefined);
        throw error;
      }
      unobserve = observeParked(options.db, options.subscriber);
      // P-11: keys parked as an unknown command type are tried first, before any new record is read.
      await retrier.start();
      void run();
    },
    async stop() {
      stopping = true;
      wake?.();
      try {
        await stream?.close();
      } catch {
        // already closed
      }
      await closed;
      unobserve?.();
      unobserve = undefined;
      await retrier.stop();
    },
  };
}
