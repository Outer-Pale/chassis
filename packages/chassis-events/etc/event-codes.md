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

Not codes, and held rather than dropped: a payload that fails the schema check (step 1c) and a command type with no handler. Both are retried in place and logged as errors until 04-18 turns them into parking; 04-18 adds the parking codes to this file.
