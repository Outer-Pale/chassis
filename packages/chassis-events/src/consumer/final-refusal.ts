/**
 * Marks an error a handler throws as a refusal, which is final (D-11, C0008 W-9, design checkpoint 4.2 "A refusal is
 * not a failure"): retrying cannot change the answer, so the record is recorded as handled, not parked and not reported.
 * A well-known symbol, so chassis-authz can mark its refusal without chassis-events importing it (D-08).
 */
export const FINAL_REFUSAL = Symbol.for("chassis.finalRefusal");

/** True only for an error that carries the marker; every other error keeps the park path. */
export function isFinalRefusal(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as Record<symbol, unknown>)[FINAL_REFUSAL] === true;
}
