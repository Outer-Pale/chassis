import { createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ProblemException, problem } from "./problem.js";
import type { Idempotency } from "./routes.js";

/** The characters and length an `Idempotency-Key` may have (D-18, T-03-46). */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * Key of the structural seam to `db.tx` (D-04): a request carrying `{ after(trx, result) }` under this key has
 * `after` run inside the transaction, after the callback returned and before the commit. chassis-db reads it;
 * neither package imports the other at run time.
 */
export const CHASSIS_TX_HOOKS = Symbol.for("chassis.tx.hooks");

/** Who asked, for what, with which key: the primary key of `chassis_idempotency` (design checkpoint 4.5). */
export interface IdempotencyScope {
  tenant_id: string;
  caller_sub: string;
  client_id: string;
  /** The declared `METHOD /path/{template}`, never the raw URL. */
  route: string;
  key: string;
}

/** A response kept for replay. Headers are lowercase names. */
export interface StoredResponse {
  request_hash: string;
  response_status: number | null;
  response_headers: Readonly<Record<string, string>> | null;
  response_body: unknown;
}

/** What is written for a 2xx response: the scope, the request hash and the response. */
export interface IdempotencyRecord extends IdempotencyScope {
  request_hash: string;
  response_status: number;
  response_headers: Readonly<Record<string, string>>;
  response_body: unknown;
}

/**
 * The storage `http({ db })` needs, met structurally by chassis-db's `createIdempotencyStore`
 * (chassis-http never imports chassis-db at run time, D-04). `read` is a plain read outside any
 * transaction; `insert` runs in the handler's own `db.tx` transaction, with `trx` as `db.tx` passed it.
 */
export interface IdempotencyStore {
  read(scope: IdempotencyScope): Promise<StoredResponse | undefined>;
  insert(trx: unknown, record: IdempotencyRecord): Promise<void>;
}

/** JSON with object keys sorted at every depth and `undefined` members left out, so equal requests give equal text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** SHA-256 hex over the canonical JSON of `{ method, route, params, query, body }` (D-19). */
export function requestHash(request: FastifyRequest, method: string, route: string): string {
  const text = canonicalJson({ method, route, params: request.params, query: request.query, body: request.body });
  return createHash("sha256").update(text).digest("hex");
}

const STORED_HEADERS = ["etag", "location", "content-type"] as const;
const DEFAULT_CONTENT_TYPE = "application/json; charset=utf-8";

function storedHeaders(reply: FastifyReply): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of STORED_HEADERS) {
    const v = reply.getHeader(name);
    if (typeof v === "string" || typeof v === "number") out[name] = String(v);
  }
  // Fastify writes the type when it serialises, after the transaction; a JSON handler never sets it.
  out["content-type"] ??= DEFAULT_CONTENT_TYPE;
  return out;
}

/**
 * The `preHandler` of one `required` or `optional` route (D-18, D-19). It runs after the token, the deadline and
 * schema validation. With no `Idempotency-Key`: 400 `idempotency-key-required` on a `required` route, otherwise
 * the handler runs and nothing is stored. With a key: a stored response for the same scope and request replays
 * (status, body, `ETag`, `Location`, `Content-Type`) and the handler does not run; a stored response for another
 * request is 422 `idempotency-key-reused`. A first request gets a `chassis.tx.hooks` entry on the request, so the
 * handler's own `db.tx` stores its 2xx response in the same transaction.
 *
 * The stored body is the value the handler's `db.tx` callback returns, so the handler must send that value.
 * It is stored as jsonb, so a replay is equal JSON, not the same bytes. Use one `db.tx` per such route.
 */
export function idempotencyPreHandler(
  store: IdempotencyStore,
  route: { method: string; path: string; idempotent: Exclude<Idempotency, "none"> },
) {
  const method = route.method.toUpperCase();
  const declared = `${method} ${route.path}`;
  return async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> => {
    const raw = request.headers["idempotency-key"];
    if (raw === undefined) {
      if (route.idempotent === "required") throw new ProblemException(problem("idempotency-key-required", 400, { detail: "This route needs an Idempotency-Key header." }));
      return undefined;
    }
    if (typeof raw !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(raw)) {
      throw new ProblemException(problem("bad-request", 400, { detail: "Idempotency-Key must be 16 to 128 characters of A-Z, a-z, 0-9, _ or -." }));
    }
    const { tenant, sub, client_id } = request.caller;
    const scope: IdempotencyScope = { tenant_id: tenant, caller_sub: sub, client_id, route: declared, key: raw };
    const hash = requestHash(request, method, route.path);

    const stored = await store.read(scope);
    if (stored !== undefined) {
      if (stored.request_hash !== hash) {
        throw new ProblemException(problem("idempotency-key-reused", 422, { detail: "This Idempotency-Key was used with a different request." }));
      }
      if (stored.response_status === null) {
        throw new ProblemException(problem("idempotency-in-progress", 409, { detail: "A request with this Idempotency-Key is still running.", retryable: true }));
      }
      reply.code(stored.response_status);
      for (const [name, value] of Object.entries(stored.response_headers ?? {})) reply.header(name, value);
      await reply.send(JSON.stringify(stored.response_body));
      return reply;
    }

    (request as unknown as Record<symbol, unknown>)[CHASSIS_TX_HOOKS] = {
      async after(trx: unknown, result: unknown): Promise<void> {
        const status = reply.statusCode;
        // Only a 2xx is kept: a failed response is never replayed (R-13, T-03-48).
        if (status < 200 || status > 299) return;
        await store.insert(trx, {
          ...scope,
          request_hash: hash,
          response_status: status,
          response_headers: storedHeaders(reply),
          response_body: result ?? null,
        });
      },
    };
    return undefined;
  };
}
