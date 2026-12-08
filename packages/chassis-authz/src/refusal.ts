import { metrics } from "@opentelemetry/api";
import type { Db } from "@outer-pale/chassis-db";
import { MESSAGE_CONTEXT } from "@outer-pale/chassis-events";
import type { EventsTrx } from "@outer-pale/chassis-events";
import { REFUSAL_ACTION } from "./audit-type.js";
import type { RefusalReason } from "./check.js";

/** Refusals of one (actor, action, object) inside this window after the first write nothing (D-11, R-12). */
export const REFUSAL_WINDOW_MS = 60_000;
/** The counter of refusals that were not written (RESEARCH OQ-8; name kept by 06-03, listed in docs/metrics.md). */
export const REFUSALS_COUNTER = "chassis.authz.refusals";

/** The part of an OpenTelemetry counter the window uses. */
export interface RefusalCounter {
  add(value: number, attributes: Record<string, string>): void;
}

export interface RefusalWindow {
  /** True when this refusal opens a window and must be written; false when it falls in an open one (counted). */
  take(actor: string, action: string, object: string): boolean;
  /** Closes the window again after its write failed, so the next refusal tries to write. */
  forget(actor: string, action: string, object: string): void;
  /** Open windows held, for tests. */
  size(): number;
}

/**
 * The per-process refusal window: one `Map` keyed `actor|action|object` to the time of the written refusal, pruned
 * whenever a new one is written. Nothing is shared or persisted: the skeleton runs one replica per service, and a
 * restart at worst writes one extra record (D-11).
 */
export function createRefusalWindow(options: { service: string; now?: () => number; counter?: RefusalCounter }): RefusalWindow {
  const now = options.now ?? Date.now;
  let counter = options.counter;
  const opened = new Map<string, number>();
  const keyOf = (actor: string, action: string, object: string): string => `${actor}|${action}|${object}`;
  return {
    take(actor, action, object) {
      const at = now();
      const key = keyOf(actor, action, object);
      const first = opened.get(key);
      if (first !== undefined && at - first < REFUSAL_WINDOW_MS) {
        counter ??= metrics.getMeter("@outer-pale/chassis-authz").createCounter(REFUSALS_COUNTER, {
          description: "Refused checks not written as audit records because one was written for the same actor, action and object in the last minute",
          unit: "{refusal}",
        });
        counter.add(1, { action, service: options.service });
        return false;
      }
      for (const [k, t] of opened) if (at - t >= REFUSAL_WINDOW_MS) opened.delete(k);
      opened.set(key, at);
      return true;
    },
    forget(actor, action, object) {
      opened.delete(keyOf(actor, action, object));
    },
    size: () => opened.size,
  };
}

/**
 * A new context for the audit's own transaction: the caller (or, in a message handler, the record's message context)
 * and the request's deadline, and nothing else. It carries no chassis-http transaction hooks, so an idempotent request
 * does not refuse it as a second transaction, and it commits on its own before the 403 is thrown (RESEARCH Pitfall 2).
 */
export function freshContext(ctx: object): object {
  const bag = ctx as Record<symbol, unknown> & { caller?: unknown; id?: unknown; correlationId?: unknown };
  const message = bag[MESSAGE_CONTEXT];
  if (message !== undefined) return { caller: bag.caller, [MESSAGE_CONTEXT]: message };
  const fresh: Record<string | symbol, unknown> = { caller: bag.caller, id: bag.id, correlationId: bag.correlationId };
  const deadline = bag[Symbol.for("chassis.deadline")];
  if (deadline !== undefined) fresh[Symbol.for("chassis.deadline")] = deadline;
  return fresh;
}

/** Writes one `<svc>.audit.refusal.v1` record in its own short `db.tx`. `db` must carry the events extension. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function recordRefusal(options: { db: Db<any>; ctx: object; action: string; object: string; reason: RefusalReason }): Promise<void> {
  await options.db.tx(freshContext(options.ctx) as Parameters<Db["tx"]>[0], async (trx) => {
    const audit = (trx as unknown as Partial<EventsTrx>).audit;
    if (typeof audit !== "function") throw new Error("authz: the database given to authz.useDb has no events extension, so the refusal audit cannot be written");
    await audit.call(trx, REFUSAL_ACTION, 1, { action: options.action, object: options.object, reason: options.reason });
  });
}
