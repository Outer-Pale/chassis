import type { FastifyInstance, FastifyRequest } from "fastify";
import { HEALTH_PATHS } from "../health.js";
import { problem, ProblemException } from "../problem.js";
import type { Caller } from "./verify.js";

/** The request symbol that holds the person a service call was made for: `{ id, via }` (D-23). */
export const ON_BEHALF_OF: unique symbol = Symbol.for("chassis.onBehalfOf");

/** The person a service caller named on an `acceptsOnBehalfOf` route, and the service that named them. */
export interface OnBehalfOf {
  readonly id: string;
  readonly via: string;
}

const SERVICE_SUB = /^svc:[a-z][a-z0-9-]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A service-context caller: `sub` equals `client_id` and is `svc:<name>` (RESEARCH OQ-2). A person's
 * `sub` is a Keycloak UUID, so the two kinds cannot be confused.
 */
export const isServiceCaller = (caller: Pick<Caller, "sub" | "client_id">): boolean =>
  caller.sub === caller.client_id && SERVICE_SUB.test(caller.sub);

interface RouteConfig {
  auth?: string;
  callers?: "person" | "service" | "both";
  acceptsOnBehalfOf?: boolean;
}

const configOf = (request: FastifyRequest): RouteConfig => (request.routeOptions.config ?? {}) as RouteConfig;

const wrongKind = (): ProblemException =>
  new ProblemException(problem("forbidden", 403, { detail: "this route takes service-context tokens only" }));

/**
 * The `onRequest` hook that enforces a route's declared `callers`. It runs after the token hook, so
 * `request.caller` is set. Health routes, 404s and `none-internal` routes are skipped.
 */
export async function callerKindHook(request: FastifyRequest): Promise<void> {
  const path = request.url.split("?")[0] ?? "";
  if (HEALTH_PATHS.includes(path) || request.is404) return;
  const config = configOf(request);
  if (config.auth === "none-internal") return;
  const service = isServiceCaller(request.caller);
  if (config.callers === "service" && !service) throw wrongKind();
  if (config.callers === "person" && service) {
    throw new ProblemException(problem("forbidden", 403, { detail: "this route takes person tokens only" }));
  }
}

const badRequest = (detail: string): ProblemException =>
  new ProblemException(problem("bad-request", 400, { detail }));

/**
 * The `preValidation` hook for `onBehalfOf` (D-23). On a route that declares `acceptsOnBehalfOf`, a
 * service caller's top-level `onBehalfOf` (a person's UUID) is moved out of the body onto the request
 * under `ON_BEHALF_OF`. Anywhere else a body carrying `onBehalfOf` is refused. `request.caller` is
 * never rewritten, so no permission check can be made as the named person.
 */
export async function onBehalfOfHook(request: FastifyRequest): Promise<void> {
  const body = request.body;
  if (typeof body !== "object" || body === null || Array.isArray(body) || !("onBehalfOf" in body)) return;
  if (!configOf(request).acceptsOnBehalfOf) throw badRequest("onBehalfOf is not accepted on this route");
  if (!isServiceCaller(request.caller)) throw badRequest("onBehalfOf is only accepted from a service caller");
  const id = (body as { onBehalfOf: unknown }).onBehalfOf;
  if (typeof id !== "string" || !UUID.test(id)) throw badRequest("onBehalfOf must be a person id (a UUID)");
  delete (body as { onBehalfOf?: unknown }).onBehalfOf;
  const value: OnBehalfOf = Object.freeze({ id, via: request.caller.sub.slice("svc:".length) });
  (request as unknown as Record<symbol, unknown>)[ON_BEHALF_OF] = value;
}

/** Registers both hooks after the token hook. */
export function installCallers(app: FastifyInstance): void {
  app.addHook("onRequest", callerKindHook);
  app.addHook("preValidation", onBehalfOfHook);
}
