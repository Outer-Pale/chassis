# chassis-events: stable event codes

Each code is the `code` field of exactly one log line. The strings are fixed (CONTEXT D-25): Phase 6's alert rules match them, so renaming one is a breaking change. `EVENT_CODES` in `src/consumer/codes.ts` is the source; the test `every event code is documented` fails if a code is missing here.

Drop and skip lines carry ids and codes only: `subscriber`, `topic`, `partition`, `offset`, `ce_id`, `ce_source`, `ce_type`. The payload is never logged. (`invalid_envelope` has no `ce_*` ids to log; it carries `missing` and `invalid`, the names of the bad headers.)

| Code | Step | Outcome | Meaning |
|------|------|---------|---------|
| `chassis.events.invalid_envelope` | 1a | dropped | The `ce_*` headers are missing or malformed. No delivery row exists (there is no tenant to count it under); the offset is committed. |
| `chassis.events.sender_mismatch` | 1a | dropped | On `ev.<svc>.<aggregate>` or `audit.<svc>`, `ce_source` is not `<svc>`. |
| `chassis.events.type_mismatch` | 1a | dropped | The `ce_type` does not belong to the topic: on `ev.<svc>.<aggregate>` it is not `<svc>.<aggregate>.<verb>.v<n>`; on `audit.<svc>` it is not `<svc>.audit.<action>.v<n>`. |
| `chassis.events.undeclared_command_sender` | 1a | dropped | On `cmd.<me>`, `ce_source` is not listed for `<me>` in `platform/index.json`. |
| `chassis.events.command_target_mismatch` | 1a | dropped | On `cmd.<me>`, the `ce_type` names another target. |
| `chassis.events.unknown_type_skipped` | 1b | skipped | An event or audit type (or major) this subscriber has no handler for. The delivery row is deleted, no inbox row is written, nothing is parked, and the offset is committed. |

Dropped and skipped records delete their `chassis_delivery` row and commit the offset. Neither writes an inbox row or a parked row.

## Parking codes

A record that cannot be handled right now is parked per key (design checkpoint 4.2, steps 2 and 4), not held. Parking writes one `chassis_parked` row (never an inbox row), deletes the delivery row and lets the offset move on, so other keys keep flowing; later records of a parked key are appended behind it, in order, without the handler. Parking lines carry the same ids as drop lines plus `reason`; never the payload. Each first park also writes one exception report through the chassis-core reporter (context kind `message`) when `reportLogger` is given; a record appended behind another is not a new failure and has no report.

| Code | Step | Outcome | Meaning |
|------|------|---------|---------|
| `chassis.events.parked` | 2, 4 | parked | The handler failed (`reason: handler-failed`), the record reached its third delivery with no outcome (`third-delivery`, the handler is not run, P-8), or the key already had a parked record (`behind`). |
| `chassis.events.unknown_command_parked` | 1b | parked | A command type on `cmd.<me>` with no handler. Parked at once; an unknown event or audit type is skipped instead. |
| `chassis.events.schema_invalid_parked` | 1c | parked | The payload is not valid JSON or fails the highest installed revision of its major. |
| `chassis.events.parking_failed` | 4 | held | Writing the parked row failed (logged at error level). The loop holds the record, commits no offset and retries with a growing wait (`retryDelayMs`, doubling to 32 times that, at most 30 s) until it works. Nothing past the record is read, so nothing is lost or reordered. |

The delivery count is taken once per delivery from Kafka. A retry in place after a database error is the same delivery, so a healthy record is not pushed toward its third delivery by an outage. A handler error that is really a database outage is parked like any other handler error until plan 04-34 adds retries before parking.
