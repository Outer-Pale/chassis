import type { Outbound } from "@outer-pale/chassis-core";
import { openFgaHttp } from "./openfga-http.js";
import type { TupleKey } from "./openfga-http.js";
import type { AuthzSettingsType } from "./settings.js";

export type { TupleKey } from "./openfga-http.js";

/**
 * How long one write may take when the caller gives no time left. The same ceiling as a check (`MAX_CHECK_MS`).
 */
export const WRITE_WAIT_MS = 3_000;

export interface WriteDeps {
  /** An outbound client with an `openfga` target, so the breaker and bulkhead apply. */
  readonly outbound: Outbound;
  /** The loaded `authz` settings: store and model. */
  readonly settings: AuthzSettingsType;
  /** The OpenFGA preshared key. Never logged. */
  readonly key: string;
}

export interface RelationshipWrite {
  readonly op: "grant" | "revoke";
  readonly tuple: TupleKey;
  /** Milliseconds left for the call. Defaults to {@link WRITE_WAIT_MS}. */
  readonly remainingMs?: number;
}

/**
 * Apply one relationship to OpenFGA (D-21): a grant writes the tuple with `on_duplicate: "ignore"`, a revoke deletes it
 * with `on_missing: "ignore"`, so applying the stored op again is harmless. A tuple the model can never hold throws 422
 * `relationship-invalid`, final; anything else that is not a valid answer throws a 503 Problem with `retryable: true`
 * (504 when the time is spent); nothing is swallowed.
 *
 * This is `@outer-pale/chassis-authz/write`, the one way to write relationships, and the shared lint config allows it only
 * in the service named `permissions` (D-19).
 */
export async function writeRelationship(deps: WriteDeps, write: RelationshipWrite): Promise<void> {
  const http = openFgaHttp({ outbound: deps.outbound, storeId: deps.settings.storeId, modelId: deps.settings.modelId, key: deps.key });
  const remaining = write.remainingMs ?? WRITE_WAIT_MS;
  if (write.op === "grant") await http.write({ writes: [write.tuple] }, remaining);
  else await http.write({ deletes: [write.tuple] }, remaining);
}

/**
 * Asks OpenFGA whether the model can hold a tuple, without writing it (M14): a check with the tuple as a contextual
 * tuple, which OpenFGA validates exactly as a write. Throws 422 `relationship-invalid` (final) when it cannot, and the
 * same 503 or 504 as {@link writeRelationship} when OpenFGA cannot answer. `permissions` calls it before it stores, so a
 * relationship OpenFGA refuses is never stored or published.
 */
export async function validateRelationship(deps: WriteDeps, tuple: TupleKey, remainingMs: number = WRITE_WAIT_MS): Promise<void> {
  const http = openFgaHttp({ outbound: deps.outbound, storeId: deps.settings.storeId, modelId: deps.settings.modelId, key: deps.key });
  await http.validate(tuple, remainingMs);
}

/**
 * Whether OpenFGA stores exactly this tuple (skeleton review M13, M15): a read, not a check, so a relation that holds
 * only through the model reads false. `permissions` compares it with its version store to count the relationships the
 * two disagree on. Throws the same 503 or 504 as {@link writeRelationship} when OpenFGA cannot answer.
 */
export async function readRelationship(deps: WriteDeps, tuple: TupleKey, remainingMs: number = WRITE_WAIT_MS): Promise<boolean> {
  const http = openFgaHttp({ outbound: deps.outbound, storeId: deps.settings.storeId, modelId: deps.settings.modelId, key: deps.key });
  return http.read(tuple, remainingMs);
}
