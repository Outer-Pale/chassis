import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { DEFAULT_TIMEOUT_MS } from "./routes.js";
import { problem } from "./problem.js";

/** Key under which the absolute deadline (epoch ms) is set on a verified request; `db.tx` reads it (D-04). */
export const CHASSIS_DEADLINE = Symbol.for("chassis.deadline");

const spent = new WeakSet<FastifyRequest>();
const signals = new WeakMap<FastifyRequest, AbortSignal>();

/**
 * The request's deadline signal, for onward calls: aborts when the time budget is spent or the
 * client goes away. (Fastify's own `request.signal` only covers the client going away.)
 */
export function requestSignal(request: FastifyRequest): AbortSignal {
  return signals.get(request) ?? request.signal;
}

/** True once this request's time budget has run out. */
export function deadlineSpent(request: FastifyRequest): boolean {
  return spent.has(request);
}

function answer504(request: FastifyRequest, reply: FastifyReply): void {
  void reply
    .code(504)
    .type("application/problem+json")
    .send(JSON.stringify({ ...problem("deadline-exceeded", 504, { retryable: false }), instance: request.url.split("?")[0] ?? "" }));
}

/**
 * Turns the edge's time budget into the signal `requestSignal(request)` returns (REQ-4.9). The deadline is the smaller of
 * `x-chassis-budget-ms` and the route's `timeoutMs`. A budget already spent answers 504 before the
 * handler runs; one that runs out later aborts the signal and answers 504. Must be installed after
 * the token hook: the header is only read once the caller is verified, so a budget on an
 * unverified request never gets this far (it was already refused with 401).
 */
export function installDeadline(app: FastifyInstance): void {
  app.addHook("onRequest", async (request, reply) => {
    // Unverified requests (health routes, unknown paths) carry no caller, hence no budget.
    if ((request as { caller?: unknown }).caller === undefined) return;
    const own = (request.routeOptions.config as { timeoutMs?: number } | undefined)?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const ms = Math.min(own, request.budgetMs ?? own);
    (request as unknown as Record<symbol, number>)[CHASSIS_DEADLINE] = Date.now() + ms;
    const controller = new AbortController();
    signals.set(request, AbortSignal.any([controller.signal, request.signal]));
    const expire = (): void => {
      spent.add(request);
      controller.abort(new Error("deadline exceeded"));
    };
    if (ms <= 0) {
      expire();
      return reply
        .code(504)
        .type("application/problem+json")
        .send(JSON.stringify({ ...problem("deadline-exceeded", 504, { retryable: false }), instance: request.url.split("?")[0] ?? "" }));
    }
    const timer = setTimeout(() => {
      expire();
      // A handler that watches the signal rejects and the error handler answers; one that does not is answered here.
      setTimeout(() => {
        if (!reply.sent) answer504(request, reply);
      }, 0).unref();
    }, ms);
    timer.unref();
    reply.raw.once("close", () => clearTimeout(timer));
  });
}
