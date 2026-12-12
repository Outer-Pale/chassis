import { readFileSync } from "node:fs";
import type { ChassisLogger, Lifecycle, PlatformIndex } from "@outer-pale/chassis-core";
import type { Db } from "@outer-pale/chassis-db";
import type { HandlerRegistration, LoopLogger } from "./consumer/loop.js";
import type { OutsideHandlerRegistration } from "./consumer/outside-tx.js";
import type { RetryOptions } from "./consumer/retry.js";
import { subscribe } from "./consumer/subscribe.js";
import type { SubscribeKafka, Subscription } from "./consumer/subscribe.js";

/** Where a service finds its own Kafka password (ADR 0013, D-08). */
export const KAFKA_PASSWORD_FILE = "/run/secrets/chassis/kafka-password";
/** The default broker list: the Compose name and the internal listener (design-checkpoint 4.10). */
export const KAFKA_BROKERS = ["kafka:9092"];

/** Kafka settings of a service. There is deliberately no password key: the password comes from a file only (ADR 0013). */
export interface EventsSettings {
  /** Default `["kafka:9092"]`; set from the config key `kafka.brokers` (`KAFKA__BROKERS`). */
  brokers?: string[];
  /** Default `svc-<service>`. */
  username?: string;
  /** Default `/run/secrets/chassis/kafka-password`. */
  passwordFile?: string;
}

/** One subscription of a service: a subscriber name, its topics and its handlers. */
export interface EventsSubscription {
  /** The subscriber name: the Kafka group id and the key of the inbox, delivery and parked rows. */
  subscriber: string;
  topics: string[];
  handlers: (HandlerRegistration | OutsideHandlerRegistration)[];
  /** Required when `topics` has a `cmd.` topic. */
  platformIndex?: PlatformIndex;
  retryDelayMs?: number;
  retries?: RetryOptions;
}

export interface StartEventsOptions {
  /** The service name; the Kafka user is `svc-<service>` unless `settings.username` says otherwise. */
  service: string;
  /** Built with the `events(...)` extension. */
  // D-25: any table type, so a service passes its typed Db<DB> with no cast.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: Db<any>;
  lifecycle: Lifecycle;
  settings?: EventsSettings;
  /** Every subscription to start. With none, `startEvents` connects to nothing (template v4 passes an empty list). */
  subscriptions: EventsSubscription[];
  logger?: LoopLogger;
  /** Where the one exception report of a first park goes. */
  reportLogger?: ChassisLogger;
}

export interface RunningEvents {
  /** Stops taking records, lets the record in hand finish its commits, and closes every consumer. Idempotent. */
  stop(): Promise<void>;
}

/** Test hooks; not part of the package API. */
export interface StartEventsHooks {
  /** Connect without SASL (the test broker is PLAINTEXT). */
  plaintext?: boolean;
  /** Replaces the wait between two connection attempts. */
  reconnectDelayMs?: (attempt: number) => number;
  /** Replaces `subscribe`, so a test can see its options and fake the connection. */
  subscribe?: typeof subscribe;
}

const MIN_WAIT_MS = 1000;
const MAX_WAIT_MS = 30_000;

/**
 * Connects to Kafka as `svc-<service>`, starts every subscription, reports Kafka in `/readyz` as an informational check
 * that never fails it (R-6, D-28), and registers a drainer that stops the consumers (ADR 0028).
 *
 * Kafka being down never stops the service: each subscription is started by a loop that keeps trying with a growing
 * wait, and starts again when its consumer ends. Writes commit to the outbox either way.
 */
export function startEvents(options: StartEventsOptions): RunningEvents {
  return startEventsWith(options, {});
}

/** {@link startEvents} with the test hooks. Not exported from the package index. */
export function startEventsWith(options: StartEventsOptions, hooks: StartEventsHooks): RunningEvents {
  if (options.subscriptions.length === 0) return { stop: async () => undefined };

  const settings = options.settings ?? {};
  const kafka: SubscribeKafka = { brokers: settings.brokers ?? KAFKA_BROKERS, clientId: `svc-${options.service}` };
  if (hooks.plaintext !== true) {
    kafka.username = settings.username ?? `svc-${options.service}`;
    kafka.password = readFileSync(settings.passwordFile ?? KAFKA_PASSWORD_FILE, "utf8");
  }

  let stopping = false;
  let signalStop!: () => void;
  const stopSignal = new Promise<"stop">((resolve) => {
    signalStop = () => resolve("stop");
  });
  const wakers = new Set<() => void>();
  const wait = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        wakers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      wakers.add(wake);
    });
  const running = new Map<string, Subscription | undefined>();
  const down = new Map<string, string>();
  const waitFor = hooks.reconnectDelayMs ?? ((attempt: number) => Math.min(MIN_WAIT_MS * 2 ** attempt, MAX_WAIT_MS));

  const supervise = async (sub: EventsSubscription): Promise<void> => {
    for (let attempt = 0; !stopping; ) {
      const { subscriber, ...rest } = sub;
      const subscription = (hooks.subscribe ?? subscribe)({
        db: options.db,
        subscriber,
        kafka,
        ...rest,
        ...(options.logger === undefined ? {} : { logger: options.logger }),
        ...(options.reportLogger === undefined ? {} : { reportLogger: options.reportLogger }),
      });
      try {
        // A start that hangs on an unreachable broker must not hold the drain: stopping abandons it, and closes it if it ever completes.
        const starting = subscription.start();
        const outcome = await Promise.race([starting.then(() => "up" as const), stopSignal]);
        if (outcome === "stop") {
          starting.then(() => subscription.stop(), () => undefined);
          return;
        }
        if (stopping) {
          await subscription.stop();
          return;
        }
      } catch (error) {
        down.set(subscriber, `cannot start: ${error instanceof Error ? error.message : String(error)}`);
        options.logger?.warn("kafka not reachable; will retry", { subscriber, attempt });
        await wait(waitFor(attempt));
        attempt += 1;
        continue;
      }
      attempt = 0;
      down.delete(subscriber);
      running.set(subscriber, subscription);
      await subscription.closed;
      running.delete(subscriber);
      if (stopping) return;
      // The ended subscription's retrier and parked gauge stop here; otherwise each restart adds one (skeleton review 03-06).
      await subscription.stop().catch(() => undefined);
      down.set(subscriber, "consumer ended");
      options.logger?.warn("consumer ended; restarting", { subscriber });
      await wait(waitFor(0));
    }
  };
  const loops = options.subscriptions.map((s) => {
    down.set(s.subscriber, "starting");
    return supervise(s);
  });

  options.lifecycle.addReadinessCheck("kafka", async () => (down.size === 0 ? true : [...down.values()][0]!), { informational: true });

  let stopped: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopped ??= (async () => {
      stopping = true;
      signalStop();
      for (const wake of [...wakers]) wake();
      await Promise.all([...running.values()].map((s) => s?.stop()));
      await Promise.all(loops);
    })();
    return stopped;
  };
  options.lifecycle.registerDrainer(stop);
  return { stop };
}
