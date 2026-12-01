import type { RouteMeta } from "@outer-pale/chassis-core";
import type { TSchema } from "typebox";
import type { FastifyReply, FastifyRequest } from "fastify";

/** A route's request timeout when it does not set one, in milliseconds (REQ-4.14). */
export const DEFAULT_TIMEOUT_MS = 15_000;
/** The longest request timeout a route may ask for, in milliseconds (REQ-4.14). */
export const MAX_TIMEOUT_MS = 18_000;

const BODY_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH"]);
const CHANGE_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const IDEMPOTENCY_VALUES: ReadonlySet<unknown> = new Set(["required", "optional", "none"]);

/** The schemas a route declares (ADR 0005 rule H-1). All are TypeBox 1.x schemas, validated as JSON Schema 2020-12. */
export interface RouteSchemas {
  /** Required when the path has `{name}` parameters. */
  params?: TSchema;
  query?: TSchema;
  /** Required for POST, PUT and PATCH. */
  body?: TSchema;
  /** One schema per status code the route answers with; at least one. */
  response: Readonly<Record<number, TSchema>>;
}

/**
 * How a route handles an `Idempotency-Key` (ID-8, D-08). `required`: the key must be sent;
 * `optional`: it may be; `none`: the route takes none (only none-internal routes and `permissions`).
 */
export type Idempotency = "required" | "optional" | "none";

/** One route of a service. Its metadata part matches `RouteMeta`, so declarations export reads the same list. */
export interface RouteDeclaration extends Omit<RouteMeta, "timeoutMs" | "idempotent"> {
  /** Required on POST, PUT, PATCH and DELETE. The declarations record it as a boolean (see `routeMeta`). */
  idempotent?: Idempotency;
  schema: RouteSchemas;
  handler: (request: FastifyRequest, reply: FastifyReply) => unknown;
  /** Defaults to 15000; more than 18000 is a configuration error. */
  timeoutMs?: number;
  /** The body limit for this route in bytes. Defaults to 1 MiB. */
  bodyLimit?: number;
}

/** Thrown when routes are refused at start-up. Lists every problem. */
export class RouteError extends Error {
  readonly errors: readonly string[];
  constructor(errors: readonly string[]) {
    super(`routes refused: ${errors.join("; ")}`);
    this.name = "RouteError";
    this.errors = errors;
  }
}

const isSchema = (v: unknown): boolean => typeof v === "object" && v !== null;

/** The only service that may declare `auth: "none-internal"`: it issues the internal tokens (REQ-5.5). */
export const NONE_INTERNAL_SERVICE = "edge-auth";

/** The other service that may declare `idempotent: "none"` on an ordinary route (owner ruling D-005). */
export const PERMISSIONS_SERVICE = "permissions";

/**
 * Every reason these routes cannot be registered. Empty when they can. `service` is the service's
 * own name; without it (or with any name but `edge-auth`) a `none-internal` route is refused.
 */
export function checkRoutes(routes: readonly RouteDeclaration[], service?: string): string[] {
  const errors: string[] = [];
  for (const r of routes) {
    const id = `${r.method} ${r.path}`;
    if (r.auth === "none-internal" && service !== NONE_INTERNAL_SERVICE) {
      errors.push(`${id}: none-internal is only allowed in ${NONE_INTERNAL_SERVICE}`);
    }
    if (r.acceptsOnBehalfOf === true && service !== PERMISSIONS_SERVICE) {
      errors.push(`${id}: acceptsOnBehalfOf is only allowed in ${PERMISSIONS_SERVICE}`);
    }
    if ((r as { public?: unknown }).public !== undefined && (r as { public?: unknown }).public !== false) {
      errors.push(`${id}: public routes are refused; every route needs an internal token`);
    }
    if (CHANGE_METHODS.has(r.method) && !IDEMPOTENCY_VALUES.has(r.idempotent)) {
      errors.push(`${id}: idempotent must be 'required', 'optional' or 'none'`);
    } else if (r.idempotent === "none" && r.auth !== "none-internal" && service !== PERMISSIONS_SERVICE) {
      errors.push(`${id}: 'none' is only allowed on none-internal routes or in ${PERMISSIONS_SERVICE}`);
    }
    const s = (r.schema ?? {}) as Partial<RouteSchemas>;
    const codes = Object.entries(s.response ?? {});
    if (codes.length === 0) errors.push(`${id}: no response schema`);
    for (const [code, schema] of codes) {
      if (!isSchema(schema)) errors.push(`${id}: response ${code} is not a schema`);
    }
    if (/\{[^}]+\}/.test(r.path) && !isSchema(s.params)) errors.push(`${id}: no params schema`);
    if (BODY_METHODS.has(r.method) && !isSchema(s.body)) errors.push(`${id}: no body schema`);
    if (r.timeoutMs !== undefined) {
      if (!Number.isInteger(r.timeoutMs) || r.timeoutMs < 1) {
        errors.push(`${id}: timeoutMs ${String(r.timeoutMs)} is not a positive integer`);
      } else if (r.timeoutMs > MAX_TIMEOUT_MS) {
        errors.push(`${id}: timeoutMs ${r.timeoutMs} is above the ${MAX_TIMEOUT_MS} ms limit`);
      }
    }
  }
  return errors;
}

/** The route metadata `defineService` exports in the declarations. */
export function routeMeta(routes: readonly RouteDeclaration[]): RouteMeta[] {
  return routes.map((r) => ({
    method: r.method,
    path: r.path,
    auth: r.auth,
    callers: r.callers,
    ...(r.acceptsOnBehalfOf === undefined ? {} : { acceptsOnBehalfOf: r.acceptsOnBehalfOf }),
    idempotent: r.method === "GET" || r.idempotent !== "none",
    ...(r.timeoutMs === undefined ? {} : { timeoutMs: r.timeoutMs }),
  }));
}

/** `/v1/examples/{id}` as Fastify writes it: `/v1/examples/:id`. */
export const fastifyPath = (path: string): string => path.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, ":$1");
