import { metrics } from "@opentelemetry/api";
import type { Histogram } from "@opentelemetry/api";
import Type from "typebox";
import type { TSchema } from "typebox";
import Value from "typebox/value";
import { OutboundDeadline, OutboundUnavailable, UpstreamError } from "@outer-pale/chassis-core";
import type { Outbound } from "@outer-pale/chassis-core";
import { FINAL_REFUSAL } from "@outer-pale/chassis-events";
import { ProblemException, problem } from "@outer-pale/chassis-http";

/** How fresh an answer must be. */
export type Consistency = "MINIMIZE_LATENCY" | "HIGHER_CONSISTENCY";

export interface TupleKey {
  readonly user: string;
  readonly relation: string;
  readonly object: string;
}

/** OpenFGA's field limits (user 512, relation 50, object 256). */
export const LIMITS = { user: 512, relation: 50, object: 256 } as const;

const CheckAnswer = Type.Object({ allowed: Type.Boolean() });
const BatchAnswer = Type.Object({
  result: Type.Record(Type.String(), Type.Object({ allowed: Type.Boolean(), error: Type.Optional(Type.Never()) })),
});
const ListAnswer = Type.Object({ objects: Type.Array(Type.String()) });
const WriteAnswer = Type.Object({});
const TupleKeyAnswer = Type.Object({ user: Type.String(), relation: Type.String(), object: Type.String() });
const ReadAnswer = Type.Object({ tuples: Type.Array(Type.Object({ key: TupleKeyAnswer })) });

const cannot = (detail: string): ProblemException =>
  new ProblemException(problem("authz-unavailable", 503, { detail, retryable: true }));

/**
 * OpenFGA's 400 for a tuple the model can never hold (a computed relation, a subject type, userset or wildcard the
 * relation does not take, a malformed field): `invalid_tuple` from a check, "Invalid tuple" from a write (OpenFGA
 * v1.23.0). A relation or type the model does not have ("... not found") is not final: a newer model may add it and
 * `permissions` may not have restarted on that model's id yet, so it stays a 503 and is retried. Any other 400, such as
 * a wrong store or model id, stays a 503.
 */
function invalidReason(raw: Buffer): string | undefined {
  let answer: { code?: unknown; message?: unknown };
  try {
    answer = JSON.parse(raw.toString("utf8")) as { code?: unknown; message?: unknown };
  } catch {
    return undefined;
  }
  const message = typeof answer.message === "string" ? answer.message : "";
  if (/ not found\b/.test(message)) return undefined;
  if (answer.code === "invalid_tuple" || /^(Invalid tuple |invalid relation: )/.test(message)) return message.slice(0, 500);
  return undefined;
}

/** A tuple OpenFGA refuses under the model: 422, not retryable, and final in a message handler (M14). */
const invalid = (reason: string): ProblemException =>
  Object.assign(
    new ProblemException(problem("relationship-invalid", 422, { detail: `OpenFGA refused the relationship: ${reason}`, retryable: false })),
    { [FINAL_REFUSAL]: true },
  );

/** Whether a tuple's fields fit OpenFGA's limits and carry no separator an id could smuggle in. */
export function tupleFits(t: TupleKey): boolean {
  return (
    t.user.length <= LIMITS.user &&
    t.relation.length <= LIMITS.relation &&
    t.object.length <= LIMITS.object &&
    !/\s/.test(t.object) &&
    !/\s/.test(t.user) &&
    (t.object.match(/[#@]/g) ?? []).length === 0
  );
}

export interface OpenFgaHttpOptions {
  readonly outbound: Outbound;
  readonly storeId: string;
  readonly modelId: string;
  /** The preshared key, read by the service from its secret file. Sent as a Bearer token and never logged. */
  readonly key: string;
}

export interface OpenFgaHttp {
  check(tuple: TupleKey, consistency: Consistency, remainingMs: number): Promise<boolean>;
  /** Answers by correlation id. */
  batchCheck(checks: readonly { id: string; tuple: TupleKey }[], consistency: Consistency, remainingMs: number): Promise<Map<string, boolean>>;
  listObjects(user: string, relation: string, type: string, consistency: Consistency, remainingMs: number): Promise<string[]>;
  write(
    change: { writes?: readonly TupleKey[]; deletes?: readonly TupleKey[] },
    remainingMs: number,
  ): Promise<void>;
  /** Throws 422 `relationship-invalid` when the model can never hold the tuple; writes nothing. */
  validate(tuple: TupleKey, remainingMs: number): Promise<void>;
  /** Whether exactly this tuple is stored. A relation that holds only through the model reads false. */
  read(tuple: TupleKey, remainingMs: number): Promise<boolean>;
}

/** How long a permission check takes at OpenFGA, in seconds (ADR 0018). */
export const CHECK_DURATION = "chassis.authz.check.duration";

const CHECK_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5];
let checkDuration: Histogram | undefined;

/** Runs one check, batch check or list call and records its duration, with `error.type` (the Problem code) when it fails. */
async function timed<T>(operation: string, fn: () => Promise<T>): Promise<T> {
  checkDuration ??= metrics.getMeter("@outer-pale/chassis-authz").createHistogram(CHECK_DURATION, {
    description: "Duration of permission checks at OpenFGA",
    unit: "s",
    advice: { explicitBucketBoundaries: CHECK_BUCKETS },
  });
  const started = performance.now();
  try {
    const out = await fn();
    checkDuration.record((performance.now() - started) / 1000, { "chassis.authz.operation": operation });
    return out;
  } catch (error) {
    const type = error instanceof ProblemException ? error.problem.code : error instanceof Error ? error.name : "error";
    checkDuration.record((performance.now() - started) / 1000, { "chassis.authz.operation": operation, "error.type": type });
    throw error;
  }
}

/**
 * OpenFGA's HTTP API through the outbound client's `openfga` target, so the breaker and bulkhead apply (D-09).
 * Every answer is checked against a TypeBox schema. Anything that is not a valid answer (breaker open, network error,
 * any non-200 status, a body that does not fit) throws a 503 Problem with `retryable: true`; a spent budget throws 504.
 * The one exception: a write or `validate` whose tuple the model can never hold throws 422 `relationship-invalid`, final.
 * Nothing here returns "allowed" except a valid `{ allowed: true }`.
 */
export function openFgaHttp(options: OpenFgaHttpOptions): OpenFgaHttp {
  const base = `/stores/${encodeURIComponent(options.storeId)}`;

  async function send(method: "GET" | "POST", path: string, body: string | undefined, remainingMs: number): Promise<{ status: number; raw: Buffer }> {
    try {
      const res = await options.outbound.request("openfga", {
        method,
        path: path === "" ? base : `${base}/${path}`,
        headers: { authorization: `Bearer ${options.key}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body }),
        remainingMs,
      });
      return { status: res.status, raw: res.body };
    } catch (error) {
      if (error instanceof OutboundDeadline) {
        throw new ProblemException(problem("deadline-exceeded", 504, { retryable: false }));
      }
      if (error instanceof OutboundUnavailable) throw cannot("the permission check could not be made (OpenFGA unavailable)");
      if (error instanceof UpstreamError) throw cannot("the permission check could not be made (OpenFGA failed)");
      throw error;
    }
  }

  async function post<T>(path: string, body: unknown, schema: TSchema, remainingMs: number, tupleWrite = false, withModel = true): Promise<T> {
    const { status, raw } = await send(
      "POST",
      path,
      JSON.stringify(withModel ? { ...(body as object), authorization_model_id: options.modelId } : body),
      remainingMs,
    );
    if (status === 400 && tupleWrite) {
      const reason = invalidReason(raw);
      if (reason !== undefined) throw invalid(reason);
    }
    if (status !== 200) throw cannot(`the permission check could not be made (OpenFGA answered ${status})`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      throw cannot("the permission check could not be made (OpenFGA answer was not JSON)");
    }
    if (!Value.Check(schema, parsed)) throw cannot("the permission check could not be made (OpenFGA answer had an unexpected shape)");
    return parsed as T;
  }

  const tupleKey = (t: TupleKey): TupleKey => ({ user: t.user, relation: t.relation, object: t.object });

  return {
    async check(tuple, consistency, remainingMs) {
      return timed("check", async () => {
        const answer = await post<{ allowed: boolean }>("check", { tuple_key: tupleKey(tuple), consistency }, CheckAnswer, remainingMs);
        return answer.allowed === true;
      });
    },
    async batchCheck(checks, consistency, remainingMs) {
      return timed("batch-check", async () => {
        const answer = await post<{ result: Record<string, { allowed: boolean }> }>(
          "batch-check",
          { checks: checks.map((c) => ({ tuple_key: tupleKey(c.tuple), correlation_id: c.id })), consistency },
          BatchAnswer,
          remainingMs,
        );
        const out = new Map<string, boolean>();
        for (const c of checks) {
          const item = answer.result[c.id];
          if (item === undefined) throw cannot("the permission check could not be made (OpenFGA answered fewer checks than sent)");
          out.set(c.id, item.allowed === true);
        }
        return out;
      });
    },
    async listObjects(user, relation, type, consistency, remainingMs) {
      return timed("list-objects", async () => {
        const answer = await post<{ objects: string[] }>("list-objects", { user, relation, type, consistency }, ListAnswer, remainingMs);
        if (!answer.objects.every((o) => o.startsWith(`${type}:`))) {
          throw cannot("the permission check could not be made (OpenFGA listed an object of another type)");
        }
        return answer.objects;
      });
    },
    async write(change, remainingMs) {
      const body: Record<string, unknown> = {};
      if (change.writes !== undefined && change.writes.length > 0) {
        body.writes = { tuple_keys: change.writes.map(tupleKey), on_duplicate: "ignore" };
      }
      if (change.deletes !== undefined && change.deletes.length > 0) {
        body.deletes = { tuple_keys: change.deletes.map(tupleKey), on_missing: "ignore" };
      }
      await post("write", body, WriteAnswer, remainingMs, true);
    },
    async validate(tuple, remainingMs) {
      // A check with the tuple as a contextual tuple: OpenFGA validates it exactly as a write would, and stores nothing.
      const key = tupleKey(tuple);
      await post("check", { tuple_key: key, contextual_tuples: { tuple_keys: [key] } }, CheckAnswer, remainingMs, true);
    },
    async read(tuple, remainingMs) {
      // Read takes no model id. A full tuple key matches that one tuple; the filter is a guard, not paging.
      const key = tupleKey(tuple);
      const answer = await post<{ tuples: { key: TupleKey }[] }>("read", { tuple_key: key, page_size: 1 }, ReadAnswer, remainingMs, false, false);
      if (answer.tuples.some((t) => t.key.user === key.user && t.key.relation === key.relation && t.key.object === key.object)) return true;
      // OpenFGA answers a Read on a store that does not exist with 200 and no tuples, so an empty answer is trusted only
      // once the store is known to exist; otherwise every tuple would read as missing.
      const store = await send("GET", "", undefined, remainingMs);
      if (store.status !== 200) throw cannot(`the relationship could not be read (OpenFGA store answered ${store.status})`);
      return false;
    },
  };
}
