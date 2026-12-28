import { createHash } from "node:crypto";
import { OutboundDeadline } from "@outer-pale/chassis-core";
import type { Outbound, ServiceTokens } from "@outer-pale/chassis-core";
import type { Aggregate, Db, TxState } from "@outer-pale/chassis-db";
import { envelopeFromContext } from "@outer-pale/chassis-events";
import { IDEMPOTENCY_KEY_PATTERN, INTERNAL_TOKEN_HEADER, ProblemException, ifMatch, problem } from "@outer-pale/chassis-http";
import { objectType } from "./grant.js";
import type { AggregateTypes } from "./grant.js";

/** Where `authz.revoke` records the revokes a request has sent, for the commit-time check. */
export const PENDING_REVOKES = Symbol.for("chassis.authz.revokes");

/** Kept back from the remaining budget for the request's own reply (as the outbound client does). */
export const MARGIN_MS = 50;

/** How long the revoke may take when the context carries no deadline or budget (tests, scripts). */
export const REVOKE_WAIT_MS = 3_000;

const PROBLEM = Symbol.for("chassis.problem");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[a-z][a-z0-9-]{0,63}$/;

/** The aggregate row a revoke is about. */
export interface RevokeTarget {
  readonly aggregate: Aggregate;
  readonly id: string;
}

export interface RevokeOptions {
  /** A relation declared on the aggregate's type in `authz({ relations })`. */
  readonly relation: string;
  /** `<type>:<id>`, for example `user:<person id>`. */
  readonly user: string;
}

/** The body of `POST /v1/revokes` (`schemas/bodies/revokes.v1.json`), less `onBehalfOf`. */
export interface RevokeBody {
  readonly object: string;
  readonly relation: string;
  readonly user: string;
  /** The stored version plus one. */
  readonly version: number;
  /** {@link revokeKey} of the request's Idempotency-Key, the object, the relation and the subject. */
  readonly key: string;
  readonly actor: { readonly type: string; readonly id: string };
}

/** Reads the stored version of one row for the caller's tenant; `undefined` when there is no such row for that tenant. */
export type VersionReader = (tenant: string, aggregate: Aggregate, id: string, remainingMs: number) => Promise<number | undefined>;

/**
 * A transaction on a request that sent a revoke committed without changing the revoked aggregate (D-14; E08 R11). The
 * transaction rolls back; the revoke stands, which leaves less access than the data says (the safe direction, D-15).
 */
export class RevokeUntouchedError extends Error {
  readonly [PROBLEM] = { status: 500, code: "internal-error" } as const;
  readonly aggregate: string;
  readonly id: string;
  constructor(aggregate: string, id: string) {
    super(`${aggregate} ${id} was revoked on but not changed in this transaction; change the aggregate the revoke is about`);
    this.name = "RevokeUntouchedError";
    this.aggregate = aggregate;
    this.id = id;
  }
}

/**
 * The revoke's idempotency key: sha256, as hex, of the canonical JSON of `{ key, object, relation, subject }` (D-14).
 * The four values are strings and the keys are written in sorted order, so `JSON.stringify` gives the same text as
 * chassis-http's `canonicalJson`.
 */
export function revokeKey(idempotencyKey: string, object: string, relation: string, subject: string): string {
  const text = JSON.stringify({ key: idempotencyKey, object, relation, subject });
  return createHash("sha256").update(text).digest("hex");
}

/**
 * The short read of the stored version (RESEARCH Pitfall 13): one pool connection, its own read-only transaction with the
 * tenant set transaction-locally, so row-level security applies, and never a second `db.tx` on the request.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function storedVersionReader(db: Db<any>): VersionReader {
  return async (tenant, aggregate, id, remainingMs) => {
    const client = await db.pool.connect();
    try {
      await client.query("begin read only");
      await client.query("select set_config('chassis.tenant_id', $1, true), set_config('statement_timeout', $2, true)", [
        tenant,
        String(Math.max(1, Math.floor(remainingMs))),
      ]);
      const r = await client.query<{ version: string }>(
        `select version::text as version from ${client.escapeIdentifier(aggregate.table)} where tenant_id = current_setting('chassis.tenant_id') and id::text = $1`,
        [id],
      );
      await client.query("commit");
      const row = r.rows[0];
      return row === undefined ? undefined : Number(row.version);
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  };
}

/** Milliseconds the request has left: its deadline, else its edge budget, else {@link REVOKE_WAIT_MS}. */
export function remainingMs(ctx: object, now: () => number): number {
  const bag = ctx as Record<symbol, unknown> & { budgetMs?: unknown };
  const deadline = bag[Symbol.for("chassis.deadline")];
  if (typeof deadline === "number") return deadline - now();
  return typeof bag.budgetMs === "number" ? bag.budgetMs : REVOKE_WAIT_MS + MARGIN_MS;
}

const unavailable = (detail: string): ProblemException => new ProblemException(problem("authz-unavailable", 503, { detail, retryable: true }));

/** Turns permissions' non-2xx answer into the request's Problem: its status and code for a refusal, 503 for a failure. */
function answerProblem(status: number, raw: Buffer): ProblemException {
  // 401 is permissions refusing this service's token, not the caller: a failure of the platform, not a refusal.
  if (status >= 500 || status === 401) return unavailable(`the revoke could not be made (permissions answered ${status})`);
  let body: { code?: unknown; retryable?: unknown } = {};
  try {
    body = JSON.parse(raw.toString("utf8")) as typeof body;
  } catch {
    // not a Problem: keep the defaults
  }
  const code = typeof body.code === "string" && CODE.test(body.code) ? body.code : "revoke-refused";
  return new ProblemException(problem(code, status, { detail: `permissions refused the revoke (${status})`, retryable: body.retryable === true }));
}

export interface RevokeDeps {
  readonly service: string;
  readonly types?: AggregateTypes;
  /** Every relation the service declared, as `type#relation`. */
  readonly declared: ReadonlySet<string>;
  readonly outbound: Outbound;
  readonly tokens: ServiceTokens | undefined;
  /** Returns the reader, or throws when it cannot (no database bound yet). */
  readonly versions: () => VersionReader;
  readonly markWrite: (ctx: object) => void;
  readonly now?: () => number;
}

/** What `authz.revoke` is. */
export type Revoke = (request: object, target: RevokeTarget, options: RevokeOptions) => Promise<void>;

/**
 * `authz.revoke`, run in a route before `db.tx` (D-14). In order, each before any network call and storing nothing: the
 * request's Idempotency-Key is required (400 `idempotency-key-required`); `If-Match` is required (428) and must be one
 * strong version (412); the row's stored version n is read for the caller's tenant (404 when there is none, another
 * tenant's row included) and must equal `If-Match` (412). Then `POST /v1/revokes` goes to permissions with a service
 * token, version n + 1 and the key from {@link revokeKey}. A refused or failed revoke throws its Problem (503 with
 * `retryable: true` when permissions cannot be reached), so the route's transaction never opens. On success the revoke
 * is recorded on the request, and the transaction fails at commit unless it changes that aggregate.
 */
export function createRevoke(deps: RevokeDeps): Revoke {
  const now = deps.now ?? Date.now;
  return async (request, target, options) => {
    const type = objectType(deps.service, target.aggregate.type, deps.types);
    if (!deps.declared.has(`${type}#${options.relation}`)) {
      throw new Error(`authz.revoke: relation "${options.relation}" on type "${type}" is not declared in authz({ relations })`);
    }
    if (deps.tokens === undefined) throw new Error(`${deps.service}: authz.revoke needs authz({ tokens }) for the call to permissions`);
    const tenant = (request as { caller?: { tenant?: unknown } }).caller?.tenant;
    if (typeof tenant !== "string" || tenant === "") throw new Error("authz.revoke needs a verified caller with a tenant");
    const headers = (request as { headers?: Record<string, unknown> }).headers ?? {};
    const idem = headers["idempotency-key"];
    if (idem === undefined) {
      throw new ProblemException(problem("idempotency-key-required", 400, { detail: "A route that revokes needs an Idempotency-Key header." }));
    }
    if (typeof idem !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(idem)) {
      throw new ProblemException(problem("bad-request", 400, { detail: "Idempotency-Key must be 16 to 128 characters of A-Z, a-z, 0-9, _ or -." }));
    }
    const expected = ifMatch(request as Parameters<typeof ifMatch>[0]);
    const stored = await deps.versions()(tenant, target.aggregate, target.id, Math.max(1, remainingMs(request, now) - MARGIN_MS));
    if (stored === undefined) throw new ProblemException(problem("not-found", 404));
    // The version sent is the stored one plus one; If-Match is only compared with it (T-05-34).
    if (stored !== expected) throw new ProblemException(problem("precondition-failed", 412));

    const columns = envelopeFromContext(request, deps.service);
    const actor = { type: columns.ce_authtype, id: columns.ce_authid };
    const object = `${type}:${target.id}`;
    const body: RevokeBody = {
      object,
      relation: options.relation,
      user: options.user,
      version: stored + 1,
      key: revokeKey(idem, object, options.relation, options.user),
      actor,
    };
    const onBehalfOf = actor.type === "app_user" && UUID.test(actor.id) ? { onBehalfOf: actor.id } : {};
    const waitMs = remainingMs(request, now) - MARGIN_MS;
    if (!(waitMs > 0)) throw new ProblemException(problem("deadline-exceeded", 504, { retryable: false }));
    const started = now();
    let status: number;
    let raw: Buffer;
    try {
      const token = await deps.tokens.get("permissions", tenant);
      const res = await deps.outbound.request("permissions", {
        method: "POST",
        path: "/v1/revokes",
        headers: {
          [INTERNAL_TOKEN_HEADER]: token,
          "content-type": "application/json",
          accept: "application/json",
          "x-chassis-correlation-id": columns.ce_correlationid,
        },
        body: JSON.stringify({ ...body, ...onBehalfOf }),
        remainingMs: waitMs - (now() - started) + MARGIN_MS,
      });
      status = res.status;
      raw = res.body;
    } catch (error) {
      if (error instanceof OutboundDeadline) throw new ProblemException(problem("deadline-exceeded", 504, { retryable: false }));
      const upstream = (error as { status?: unknown }).status;
      throw unavailable(typeof upstream === "number" ? `the revoke could not be made (permissions answered ${upstream})` : "the revoke could not be made (permissions unavailable)");
    }
    if (status < 200 || status >= 300) throw answerProblem(status, raw);

    deps.markWrite(request);
    const bag = request as Record<symbol, unknown>;
    const pending = (bag[PENDING_REVOKES] as { aggregate: string; id: string }[] | undefined) ?? [];
    pending.push({ aggregate: target.aggregate.type, id: target.id });
    bag[PENDING_REVOKES] = pending;
  };
}

/**
 * The commit-time check (the extension's `beforeCommit`): every revoke this request sent must be about an aggregate the
 * transaction changed or deleted, or the transaction fails with {@link RevokeUntouchedError}.
 */
export function checkRevokesTouched(ctx: object, state: TxState): void {
  const pending = (ctx as Record<symbol, unknown>)[PENDING_REVOKES] as readonly { aggregate: string; id: string }[] | undefined;
  if (pending === undefined) return;
  for (const p of pending) {
    const touched = state.results.some((r) => r.aggregate === p.aggregate && r.id === p.id && r.op !== "create");
    if (!touched) throw new RevokeUntouchedError(p.aggregate, p.id);
  }
}
