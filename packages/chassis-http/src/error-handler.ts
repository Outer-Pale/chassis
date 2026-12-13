import { reportException, type ChassisLogger } from "@outer-pale/chassis-core";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { deadlineSpent } from "./deadline.js";
import { IdempotencyReplay, sendStored } from "./idempotency.js";
import { Problem, ProblemException, problem } from "./problem.js";

/**
 * Key of the structural marker chassis-db errors carry (`{ status, code, retryable? }`), so they
 * become Problems without chassis-db importing chassis-http (D-04, D-18).
 */
export const CHASSIS_PROBLEM = Symbol.for("chassis.problem");

function markedProblem(error: unknown): Problem | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const marker = (error as Record<symbol, unknown>)[CHASSIS_PROBLEM];
  if (typeof marker !== "object" || marker === null) return undefined;
  const { status, code, retryable } = marker as { status?: unknown; code?: unknown; retryable?: unknown };
  if (typeof status !== "number" || !Number.isInteger(status) || status < 400 || status > 499) return undefined;
  if (typeof code !== "string" || code === "") return undefined;
  // Only status, code and retryable are copied: never a message or detail (T-03-21).
  return problem(code, status, typeof retryable === "boolean" ? { retryable } : {});
}

const CODES: Readonly<Record<number, string>> = {
  400: "bad-request",
  401: "unauthenticated",
  403: "forbidden",
  404: "not-found",
  409: "conflict",
  412: "precondition-failed",
  413: "payload-too-large",
  415: "unsupported-media-type",
  422: "unprocessable",
  428: "precondition-required",
  429: "too-many-requests",
  503: "unavailable",
  504: "gateway-timeout",
};

interface Violation {
  instancePath?: string;
  message?: string;
}

function send(request: FastifyRequest, reply: FastifyReply, body: Problem): FastifyReply {
  const withInstance: Problem = { ...body, instance: body.instance ?? request.url.split("?")[0] ?? "" };
  // A string is sent as is, so no route response schema reshapes the Problem.
  return reply.code(body.status).type("application/problem+json").send(JSON.stringify(withInstance));
}

/**
 * The chassis error handler (ADR 0009 9.2): every error leaves as an RFC 9457 Problem.
 * Thrown Problems and 4xx errors are answered as they are and never reported; any other
 * error is a 500 with no detail and one exception report.
 */
export function chassisErrorHandler(logger: ChassisLogger) {
  return (error: FastifyError | Error, request: FastifyRequest, reply: FastifyReply): FastifyReply | Promise<FastifyReply> => {
    if (error instanceof IdempotencyReplay) return sendStored(reply, error.stored);
    if (error instanceof ProblemException) return send(request, reply, error.problem);
    const marked = markedProblem(error);
    if (marked !== undefined) return send(request, reply, marked);
    // A handler that failed because its time budget ran out is a 504, not a fault: no report.
    if (deadlineSpent(request)) return send(request, reply, problem("deadline-exceeded", 504, { retryable: false }));

    const fe = error as FastifyError;
    if (Array.isArray(fe.validation)) {
      const context = fe.validationContext;
      const prefix = context === undefined || context === "body" ? "" : `/${context}`;
      const errors = (fe.validation as Violation[]).map((v) => ({
        pointer: `${prefix}${v.instancePath ?? ""}`,
        detail: v.message ?? "invalid",
      }));
      return send(request, reply, problem("validation-failed", 400, { detail: "The request failed validation.", errors }));
    }

    const status = typeof fe.statusCode === "number" ? fe.statusCode : 500;
    if (status >= 400 && status < 500) {
      return send(request, reply, problem(CODES[status] ?? `http-${status}`, status));
    }

    reportException(logger, error, {
      event: "chassis.http.unhandled_error",
      contextKind: "request",
      tenant: request.caller?.tenant,
      correlationId: request.correlationId ?? request.id,
    });
    return send(request, reply, problem("internal-error", 500, { retryable: false }));
  };
}

/** Installs the error handler and a 404 Problem on an instance. */
export function installErrorHandler(app: FastifyInstance, logger: ChassisLogger): void {
  app.setErrorHandler(chassisErrorHandler(logger));
  app.setNotFoundHandler((request, reply) => send(request, reply, problem("not-found", 404)));
}
