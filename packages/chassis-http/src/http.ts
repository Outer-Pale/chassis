import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { FastifyOtelInstrumentation } from "@fastify/otel";
import { context, isSpanContextValid, trace } from "@opentelemetry/api";
import { lifecycle as sharedLifecycle, type ChassisLogger, type Lifecycle } from "@outer-pale/chassis-core";
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { Compile } from "typebox/compile";
import type { TSchema } from "typebox";
import { installErrorHandler } from "./error-handler.js";
import { createInternalTokenVerifier, internalTokenHook, type VerifierOptions } from "./auth/verify.js";
import { installDeadline } from "./deadline.js";
import { idempotencyPreHandler, type IdempotencyStore } from "./idempotency.js";
import { problem } from "./problem.js";
import { HEALTH_PATHS, registerHealth } from "./health.js";
import { DEFAULT_TIMEOUT_MS, RouteError, checkRoutes, fastifyPath, type RouteDeclaration } from "./routes.js";
import { installCallers } from "./auth/callers.js";
import { installRequestDuration } from "./metrics.js";

/** The idle time Fastify keeps a keep-alive socket open, in milliseconds. Above Kong's 60 s upstream idle timeout (D-07). */
export const KEEP_ALIVE_TIMEOUT_MS = 65_000;

export interface HttpOptions {
  routes: readonly RouteDeclaration[];
  logger: ChassisLogger;
  /** The ingress address or CIDR whose forwarded headers are trusted. Never `true`; absent means none. */
  trustProxy?: string | readonly string[];
  /**
   * What internal tokens are checked against: the service's own name as `audience`, and the
   * `auth.issuer` and `auth.jwksUrl` settings. Verification cannot be turned off.
   */
  auth: VerifierOptions;
  /** Defaults to the process-wide lifecycle. */
  lifecycle?: Lifecycle;
  /**
   * Where idempotency keys are kept: chassis-db's `createIdempotencyStore(db)`. With it, every change route
   * declared `idempotent: 'required'` or `'optional'` replays or refuses by `Idempotency-Key`. Without it
   * (a service with no database, such as edge-auth) the header is not looked at.
   */
  db?: IdempotencyStore;
}

const CONNECTION_TIMEOUT_MS = 10_000;
/** Time a socket stays open beyond a route's timeout, so a late 504 can still be written. */
const SOCKET_SLACK_MS = 5_000;

const TRACEPARENT = /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/;

/** The request id: the W3C trace id of the request. A client's `x-request-id` is never used. */
function traceIdOf(req: IncomingMessage): string {
  const header = req.headers["traceparent"];
  const match = typeof header === "string" ? TRACEPARENT.exec(header) : null;
  if (match?.[1] !== undefined && match[1] !== "0".repeat(32)) return match[1];
  const sc = trace.getSpan(context.active())?.spanContext();
  if (sc !== undefined && isSpanContextValid(sc)) return sc.traceId;
  return randomBytes(16).toString("hex");
}

const validators = new WeakMap<object, ReturnType<typeof Compile>>();
function validatorFor(schema: TSchema): ReturnType<typeof Compile> {
  let v = validators.get(schema);
  if (v === undefined) {
    v = Compile(schema);
    validators.set(schema, v);
  }
  return v;
}

/**
 * Builds the service's Fastify 5 instance with the chassis settings (ADR 0005 5.1):
 * the routes, `/livez` and `/readyz`, schemas validated as JSON Schema 2020-12 by TypeBox,
 * and a drain that waits for requests in progress. Call `listen` on the result; the
 * service becomes ready when it listens. Throws {@link RouteError} when a route is refused.
 */
export async function http(options: HttpOptions): Promise<FastifyInstance> {
  const errors = checkRoutes(options.routes, options.auth.audience);
  if (errors.length > 0) throw new RouteError(errors);
  const state = options.lifecycle ?? sharedLifecycle;
  const requestTimeout = Math.max(DEFAULT_TIMEOUT_MS, ...options.routes.map((r) => r.timeoutMs ?? 0));

  const app = Fastify({
    loggerInstance: options.logger as FastifyBaseLogger,
    genReqId: (req) => traceIdOf(req),
    requestIdHeader: false,
    logController: new LogController({ requestIdLogLabel: "trace_id" }),
    connectionTimeout: CONNECTION_TIMEOUT_MS,
    keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
    requestTimeout,
    bodyLimit: 1_048_576,
    trustProxy: options.trustProxy === undefined ? false : [...[options.trustProxy].flat()],
    return503OnClosing: true,
  });

  // Schemas are TypeBox 1.x: compile and check them as JSON Schema 2020-12 (ADR 0005 5.2).
  app.setValidatorCompiler(({ schema, httpPart }) => {
    const v = validatorFor(schema as TSchema);
    return (data) => {
      // Only strings from the path and query are converted; a JSON body is never coerced.
      const converted = httpPart === "params" || httpPart === "querystring" ? v.Convert(data) : data;
      if (v.Check(converted)) return { value: converted };
      const errors = v.Errors(converted);
      const error = new Error(errors[0]?.message ?? "invalid") as Error & { validation: unknown };
      error.validation = errors.map((e) => ({ instancePath: e.instancePath, message: e.message }));
      return { error };
    };
  });
  app.setSerializerCompiler(({ schema }) => {
    const v = validatorFor(schema as TSchema);
    return (data) => JSON.stringify(v.Clean(data));
  });

  await app.register(new FastifyOtelInstrumentation().plugin());
  installRequestDuration(app);

  // While draining: refuse new work, keep health routes up, and close keep-alive sockets.
  let inflight = 0;
  let idle: (() => void) | undefined;
  app.addHook("onRequest", async (request, reply) => {
    // The 10 s connection timeout guards idle sockets; a route may legitimately run longer (REQ-4.14).
    const socket = request.raw.socket;
    const own = request.routeOptions.config as { timeoutMs?: number } | undefined;
    if (own?.timeoutMs !== undefined && typeof socket.setTimeout === "function") {
      socket.setTimeout(own.timeoutMs + SOCKET_SLACK_MS);
      // Back to what Node sets for an idle keep-alive socket.
      reply.raw.once("close", () => {
        if (!socket.destroyed) socket.setTimeout(KEEP_ALIVE_TIMEOUT_MS);
      });
    }
    const path = request.url.split("?")[0] ?? "";
    if (HEALTH_PATHS.includes(path)) return;
    if (state.draining) {
      return reply
        .code(503)
        .header("connection", "close")
        .type("application/problem+json")
        .send(JSON.stringify(problem("unavailable", 503, { instance: path })));
    }
    inflight += 1;
    reply.raw.once("close", () => {
      inflight -= 1;
      if (inflight === 0) idle?.();
    });
  });
  app.addHook("onSend", async (_request, reply) => {
    if (state.draining) void reply.header("connection", "close");
  });

  // Every route except the health routes needs an internal token addressed to this service (REQ-4.4).
  const verifyToken = internalTokenHook(createInternalTokenVerifier(options.auth));
  app.decorateRequest("caller", undefined as never);
  app.decorateRequest("correlationId", undefined);
  app.decorateRequest("budgetMs", undefined);
  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?")[0] ?? "";
    if (HEALTH_PATHS.includes(path) || request.is404) return;
    // The one route kind with no token: edge-auth's own routes, refused in every other service (REQ-5.5).
    if ((request.routeOptions.config as { auth?: string } | undefined)?.auth === "none-internal") return;
    await verifyToken(request, reply);
  });

  installCallers(app);
  installDeadline(app);

  installErrorHandler(app, options.logger);
  registerHealth(app, state);
  const store = options.db;
  for (const r of options.routes) {
    const keyed = store !== undefined && r.method !== "GET" && (r.idempotent === "required" || r.idempotent === "optional");
    app.route({
      method: r.method,
      url: fastifyPath(r.path),
      schema: { ...r.schema },
      bodyLimit: r.bodyLimit ?? 1_048_576,
      config: {
        timeoutMs: r.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        auth: r.auth,
        callers: r.callers,
        acceptsOnBehalfOf: r.acceptsOnBehalfOf === true,
      } as Record<string, unknown>,
      ...(keyed ? { preHandler: idempotencyPreHandler(store, { method: r.method, path: r.path, idempotent: r.idempotent as "required" | "optional" }) } : {}),
      handler: r.handler,
    });
  }

  state.registerDrainer(async () => {
    if (inflight > 0) await new Promise<void>((resolve) => (idle = resolve));
    await app.close();
  });
  app.server.once("listening", () => state.markReady());
  return app;
}
