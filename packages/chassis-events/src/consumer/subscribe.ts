import { Consumer, MessagesStreamModes } from "@platformatic/kafka";
import type { Db } from "@outer-pale/chassis-db";
import { kafkaOptions } from "../kafka.js";
import { StoppedError, handleRecord } from "./loop.js";
import type { Handler, LoopLogger, RawRecord } from "./loop.js";
import type { RecordPosition } from "./delivery.js";

export type { ConsumedMessage, Handler } from "./loop.js";

/** How to reach Kafka. Without `username` the connection is PLAINTEXT (tests); with it, SCRAM-SHA-512 (D-08). */
export interface SubscribeKafka {
  brokers: string[];
  username?: string;
  password?: string;
  clientId?: string;
}

export interface SubscribeOptions {
  db: Db;
  /** The subscriber name: the Kafka group id and the key of the inbox, delivery and parked rows (D-20). */
  subscriber: string;
  topics: string[];
  /** Handlers by `ce_type`. */
  handlers: Record<string, Handler>;
  kafka: SubscribeKafka;
  logger?: LoopLogger;
  /** How long a failing record waits before it is tried again. Default 1000 ms. */
  retryDelayMs?: number;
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
  const clientId = options.kafka.clientId ?? options.subscriber;
  const connection =
    options.kafka.username === undefined
      ? { clientId, bootstrapBrokers: options.kafka.brokers }
      : kafkaOptions({ brokers: options.kafka.brokers, username: options.kafka.username, password: options.kafka.password ?? "", clientId });
  const consumer = new Consumer({ ...connection, groupId: options.subscriber });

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
        await handleRecord(
          {
            db: options.db,
            subscriber: options.subscriber,
            handlers: options.handlers,
            logger,
            sleep,
            retryDelayMs: options.retryDelayMs ?? 1000,
            isStopping: () => stopping,
            ...(hooks.onAfterDbCommit === undefined ? {} : { onAfterDbCommit: hooks.onAfterDbCommit }),
          },
          message as unknown as RawRecord,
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
      stream = await consumer.consume({
        autocommit: false,
        mode: MessagesStreamModes.COMMITTED,
        fallbackMode: "earliest",
        topics: options.topics,
        sessionTimeout: 30_000,
        heartbeatInterval: 3_000,
      });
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
    },
  };
}
