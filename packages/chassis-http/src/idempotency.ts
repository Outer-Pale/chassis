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

/** What is written for a 2xx response: the scope and the response. */
export interface IdempotencyRecord extends IdempotencyScope {
  response_status: number;
  response_headers: Readonly<Record<string, string>>;
  response_body: unknown;
}

/**
 * The storage `http({ db })` needs, met structurally by chassis-db's `createIdempotencyStore`
 * (chassis-http never imports chassis-db at run time, D-04). `read` is a plain read outside any
 * transaction. `begin`, `complete` and `release` run in the handler's own `db.tx` transaction, with `trx` as
 * `db.tx` passed it: `begin` claims the key first (a running twin makes it fail `55P03` after 100 ms, a committed one
 * `23505`), `complete` stores a 2xx response, `release` drops the claim for any other response.
 */
export interface IdempotencyStore {
  read(scope: IdempotencyScope): Promise<StoredResponse | undefined>;
  begin(trx: unknown, scope: IdempotencyScope, requestHash: string): Promise<void>;
  complete(trx: unknown, record: IdempotencyRecord): Promise<void>;
  release(trx: unknown, scope: IdempotencyScope): Promise<void>;
}

/**
 * Thrown from the transaction when a twin committed the key between this request's short read and its claim.
 * The error handler answers it with the twin's stored response (or 422 when the request differs): it replays.
 */
export class IdempotencyReplay extends Error {
  readonly stored: StoredResponse;
  constructor(stored: StoredResponse) {
    super("idempotency key already used by a committed request");
    this.name = "IdempotencyReplay";
    this.stored = stored;
  }
}

/** Answers `reply` with a stored 2xx: its status, headers and body. */
export async function sendStored(reply: FastifyReply, stored: StoredResponse): Promise<FastifyReply> {
  reply.code(stored.response_status ?? 200);
  for (const [name, value] of Object.entries(stored.response_headers ?? {})) reply.header(name, value);
  return reply.send(JSON.stringify(stored.response_body));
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
      return sendStored(reply, stored);
    }

    (request as unknown as Record<symbol, unknown>)[CHASSIS_TX_HOOKS] = {
      async before(trx: unknown): Promise<void> {
        try {
          await store.begin(trx, scope, hash);
        } catch (e) {
          const code = (e as { code?: unknown } | null)?.code;
          // A twin is running: its uncommitted key outlasted the 100 ms lock wait (D-18).
          if (code === "55P03") throw new ProblemException(problem("idempotency-in-progress", 409, { detail: "A request with this Idempotency-Key is still running.", retryable: true }));
          if (code === "23505") {
            // A twin committed after the short read. The aborted transaction rolls back; this read is on its own connection.
            const winner = await store.read(scope);
            if (winner === undefined || winner.response_status === null) {
              throw new ProblemException(problem("idempotency-in-progress", 409, { detail: "A request with this Idempotency-Key is still running.", retryable: true }));
            }
            if (winner.request_hash !== hash) {
              throw new ProblemException(problem("idempotency-key-reused", 422, { detail: "This Idempotency-Key was used with a different request." }));
            }
            throw new IdempotencyReplay(winner);
          }
          throw e;
        }
      },
      async after(trx: unknown, result: unknown): Promise<void> {
        const status = reply.statusCode;
        // Only a 2xx is kept: a failed response is never replayed (R-13, T-03-48), and its key is freed (ID-5).
        if (status < 200 || status > 299) {
          await store.release(trx, scope);
          return;
        }
        await store.complete(trx, {
          ...scope,
          response_status: status,
          response_headers: storedHeaders(reply),
          response_body: result ?? null,
        });
      },
    };
    return undefined;
  };
}
