/**
 * The stable event codes (D-25). Each is the `code` field of one log line, so Phase 6's alert rules match these exact
 * strings: renaming one is a breaking change. Documented in `etc/event-codes.md`, with the parking codes.
 */
export const EVENT_CODES = Object.freeze({
  /** The `ce_*` headers are missing or malformed (design checkpoint 4.2, step 1a). Dropped. */
  invalidEnvelope: "chassis.events.invalid_envelope",
  /** `ce_source` is not the service that owns the topic (step 1a). Dropped. */
  senderMismatch: "chassis.events.sender_mismatch",
  /** `ce_type` does not belong to the topic's service and aggregate (step 1a). Dropped. */
  typeMismatch: "chassis.events.type_mismatch",
  /** On `cmd.<me>`, `ce_source` is not a declared sender in `platform/index.json` (step 1a). Dropped. */
  undeclaredCommandSender: "chassis.events.undeclared_command_sender",
  /** On `cmd.<me>`, `ce_type` names another target (step 1a). Dropped. */
  commandTargetMismatch: "chassis.events.command_target_mismatch",
  /** An event or audit type or major the subscriber does not handle (step 1b). Skipped. */
  unknownTypeSkipped: "chassis.events.unknown_type_skipped",
  /** A record was parked: its handler failed, it reached its third delivery, or it sits behind a parked record of its key (step 2 and 4). */
  parked: "chassis.events.parked",
  /** A command type with no handler on `cmd.<me>` was parked (step 1b). */
  unknownCommandParked: "chassis.events.unknown_command_parked",
  /** A payload that fails the highest installed schema revision of its major was parked (step 1c). */
  schemaInvalidParked: "chassis.events.schema_invalid_parked",
  /** Writing the parked row failed; the loop holds the record, commits no offset and retries. */
  parkingFailed: "chassis.events.parking_failed",
  /** Retries of a parked key ran out; it stays parked until redriven (C0024 R-1: the second and last report of the episode). */
  parkedExhausted: "chassis.events.parked_exhausted",
  /** A handler threw a final refusal (`Symbol.for("chassis.finalRefusal")`): the record is recorded as handled, not parked and not reported (D-11). */
  finalRefusal: "chassis.events.final_refusal",
} as const);

export type EventCode = (typeof EVENT_CODES)[keyof typeof EVENT_CODES];
