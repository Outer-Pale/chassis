import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import Value from "typebox/value";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Span } from "@opentelemetry/api";
import { problem, ProblemException } from "../problem.js";
import { InternalTokenClaims } from "./claims.js";

/** What the service verifies against. `audience` is the service's own name. */
export interface VerifierOptions {
  issuer: string;
  audience: string;
  jwksUrl: string;
}

/** Who is calling, built from verified claims only. Frozen. */
export type Caller = Readonly<Pick<InternalTokenClaims, "sub" | "client_id" | "tenant" | "scope" | "jti">>;

/** The header edge-auth puts the internal token in. */
export const INTERNAL_TOKEN_HEADER = "x-chassis-internal-token";

declare module "fastify" {
  interface FastifyRequest {
    /** The verified caller. Set by the chassis before any handler runs; never read from a header. */
    caller: Caller;
    /** `x-chassis-correlation-id`, read only after the token verified. */
    correlationId: string | undefined;
    /** `x-chassis-budget-ms`, read only after the token verified: a non-negative integer (0 is spent) or undefined. */
    budgetMs: number | undefined;
  }
}

const refused = (reason: string): ProblemException =>
  new ProblemException(problem("unauthenticated", 401, { detail: reason }));

/** Errors that mean the token is bad. Anything else (key fetch failed, timed out) is the service's problem. */
const isBadToken = (e: unknown): boolean =>
  e instanceof errors.JOSEError &&
  !(e instanceof errors.JWKSTimeout) &&
  !(e instanceof errors.JWKSInvalid) &&
  e.code !== "ERR_JOSE_GENERIC";

/**
 * Returns a function that verifies one internal token: EdDSA, `typ` `at+jwt`, the exact issuer,
 * the service as the only audience, a `jti`, and at most 60 s old. Keys come from the JWKS URL
 * (10 min cache, 30 s cooldown, 5 s timeout; C0006 I-5). A bad token throws a 401 Problem; keys
 * that cannot be fetched throw a 503 Problem with `retryable` true.
 */
export function createInternalTokenVerifier(options: VerifierOptions): (token: string) => Promise<InternalTokenClaims> {
  const keys = createRemoteJWKSet(new URL(options.jwksUrl), {
    cacheMaxAge: 600_000,
    cooldownDuration: 30_000,
    timeoutDuration: 5_000,
  });
  return async (token) => {
    let payload;
    try {
      ({ payload } = await jwtVerify(token, keys, {
        algorithms: ["EdDSA"],
        typ: "at+jwt",
        issuer: options.issuer,
        audience: options.audience,
        requiredClaims: ["sub", "client_id", "jti", "iat"],
        maxTokenAge: "60s",
        clockTolerance: "5s",
      }));
    } catch (e) {
      if (isBadToken(e)) throw refused((e as errors.JOSEError).code);
      throw new ProblemException(problem("unavailable", 503, { detail: "token keys cannot be fetched" }));
    }
    if (!Value.Check(InternalTokenClaims, payload)) throw refused("claims");
    return payload;
  };
}

/** The `@fastify/otel` request decorator, when that plugin is registered. */
type OtelRequest = FastifyRequest & { opentelemetry?: () => { span?: Span | null } };

const BUDGET = /^\d{1,9}$/;
const CORRELATION = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * The `onRequest` hook body: verify the token, then set `request.caller` and, only then,
 * read the two `x-chassis-*` request headers. Health routes are never passed to it.
 */
export function internalTokenHook(
  verify: (token: string) => Promise<InternalTokenClaims>,
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (request, reply) => {
    const token = request.headers[INTERNAL_TOKEN_HEADER];
    if (typeof token !== "string" || token === "") throw refused("no-token");
    const claims = await verify(token);
    request.caller = Object.freeze({
      sub: claims.sub,
      client_id: claims.client_id,
      tenant: claims.tenant,
      scope: claims.scope,
      jti: claims.jti,
    });
    const correlation = request.headers["x-chassis-correlation-id"];
    request.correlationId = typeof correlation === "string" && CORRELATION.test(correlation) ? correlation : undefined;
    // ADR 0017 and 0021: the tenant and the correlation id on every later line and on the request's span. With no
    // incoming correlation id the request starts one, named by its own id, as the event context does.
    const bound = { tenant: claims.tenant, correlation_id: request.correlationId ?? request.id };
    request.log = request.log.child(bound);
    reply.log = request.log;
    (request as OtelRequest).opentelemetry?.().span?.setAttributes(bound);
    const budget = request.headers["x-chassis-budget-ms"];
    request.budgetMs = typeof budget === "string" && BUDGET.test(budget) ? Number(budget) : undefined;
  };
}
