import type { FastifyReply, FastifyRequest } from "fastify";
import { ProblemException, problem } from "./problem.js";

/** Sets the strong `ETag` header for an aggregate version (AG-5, D-18): the version in quotes. */
export function setEtag(reply: FastifyReply, version: number | bigint | string): FastifyReply {
  return reply.header("etag", `"${String(version)}"`);
}

/**
 * Reads the version a change is conditional on from `If-Match` (AG-5, D-18). A missing header
 * is 428 `precondition-required`; anything but one strong numeric validator (weak `W/"3"`, `*`,
 * a list, a non-number) is 412 `precondition-failed`.
 */
export function ifMatch(request: FastifyRequest): number {
  const raw = request.headers["if-match"];
  if (raw === undefined) throw new ProblemException(problem("precondition-required", 428));
  const match = typeof raw === "string" ? /^"(\d{1,15})"$/.exec(raw) : null;
  if (match === null || match[1] === undefined) throw new ProblemException(problem("precondition-failed", 412));
  return Number(match[1]);
}
