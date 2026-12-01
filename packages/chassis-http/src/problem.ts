import Type, { type Static } from "typebox";

/** The base of every Problem `type` URI the chassis publishes (D-09, R-1 no-domain form). One-way once released. */
export const PROBLEM_TYPE_BASE = "https://outer-pale.github.io/set-piece-project/problems/";

/** One validation failure inside a Problem (ADR 0009 9.2). */
export const ProblemFailure = Type.Object({
  /** A JSON Pointer to the failing value. */
  pointer: Type.String(),
  detail: Type.String(),
});

/** The RFC 9457 Problem Details body with the chassis extension members (ADR 0009 9.2). `tenant` is never a member. */
export const Problem = Type.Object({
  type: Type.String(),
  title: Type.String(),
  status: Type.Integer(),
  detail: Type.Optional(Type.String()),
  instance: Type.Optional(Type.String()),
  code: Type.String(),
  retryable: Type.Boolean(),
  errors: Type.Optional(Type.Array(ProblemFailure)),
});
export type Problem = Static<typeof Problem>;

export interface ProblemInit {
  title?: string;
  detail?: string;
  instance?: string;
  retryable?: boolean;
  errors?: readonly { pointer: string; detail: string }[];
}

const TITLES: Readonly<Record<number, string>> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  412: "Precondition Failed",
  413: "Content Too Large",
  415: "Unsupported Media Type",
  422: "Unprocessable Content",
  428: "Precondition Required",
  429: "Too Many Requests",
  500: "Internal Server Error",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

/** Builds a Problem. `code` is the stable machine code and the last part of the `type` URI. */
export function problem(code: string, status: number, init: ProblemInit = {}): Problem {
  const body: Problem = {
    type: `${PROBLEM_TYPE_BASE}${code}`,
    title: init.title ?? TITLES[status] ?? `Error ${status}`,
    status,
    code,
    retryable: init.retryable ?? (status === 503 || status === 504),
  };
  if (init.detail !== undefined) body.detail = init.detail;
  if (init.instance !== undefined) body.instance = init.instance;
  if (init.errors !== undefined) body.errors = [...init.errors];
  return body;
}

/** Throw this from a handler to answer with a chosen Problem. */
export class ProblemException extends Error {
  readonly problem: Problem;
  constructor(body: Problem) {
    super(body.title);
    this.name = "ProblemException";
    this.problem = body;
  }
}
