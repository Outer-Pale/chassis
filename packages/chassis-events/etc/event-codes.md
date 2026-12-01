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

| `chassis.events.final_refusal` | 4 | handled | The handler threw an error carrying `Symbol.for("chassis.finalRefusal")` (exported as `FINAL_REFUSAL`; `isFinalRefusal`). The handler's transaction rolls back; the inbox row and delivery clean-up commit in a fresh one. Nothing is parked and no exception report is made. Only a marked error is final: any other error parks. |

Dropped and skipped records delete their `chassis_delivery` row and commit the offset. Neither writes an inbox row or a parked row.

## Parking codes

A record that cannot be handled right now is parked per key (design checkpoint 4.2, steps 2 and 4), not held. Parking writes one `chassis_parked` row (never an inbox row), deletes the delivery row and lets the offset move on, so other keys keep flowing; later records of a parked key are appended behind it, in order, without the handler. Parking lines carry the same ids as drop lines plus `reason`; never the payload. Each first park also writes one exception report through the chassis-core reporter (context kind `message`) when `reportLogger` is given; a record appended behind another is not a new failure and has no report.

| Code | Step | Outcome | Meaning |
|------|------|---------|---------|
| `chassis.events.parked` | 2, 4 | parked | The handler failed (`reason: handler-failed`), the record reached its third delivery with no outcome (`third-delivery`, the handler is not run, P-8), or the key already had a parked record (`behind`). |
| `chassis.events.unknown_command_parked` | 1b | parked | A command type on `cmd.<me>` with no handler. Parked at once; an unknown event or audit type is skipped instead. |
| `chassis.events.schema_invalid_parked` | 1c | parked | The payload is not valid JSON or fails the highest installed revision of its major. |
| `chassis.events.parked_exhausted` | retry | stays parked | The retries of a parked key ran out (see "Retries of parked keys"). Logged once, with the second and last exception report of the episode. |
| `chassis.events.parking_failed` | 4 | held | Writing the parked row failed (logged at error level). The loop holds the record, commits no offset and retries with a growing wait (`retryDelayMs`, doubling to 32 times that, at most 30 s) until it works. Nothing past the record is read, so nothing is lost or reordered. |

The delivery count is taken once per delivery from Kafka. A retry in place after a database error is the same delivery, so a healthy record is not pushed toward its third delivery by an outage. A handler error that is really a database outage is parked like any other handler error; the retries below are what recovers it.

## Retries of parked keys

A timer retries each parked key, outside the Kafka loop. Waits: 1 s, 5 s, 30 s and 2 min after the failures that park and retry it (`RETRY_SCHEDULE_MS`), each multiplied by a random factor between 0.8 and 1.2, so five attempts in all (`MAX_ATTEMPTS`), counted in `chassis_parked.attempts`. One attempt is one transaction in the record's tenant under the key's lock: the inbox first (a record already handled is only cleared), then the handler. On success the inbox row is written, the parked row deleted and the key's next parked record is tried, in the order parked. A failure is counted in its own transaction. A failure of the database itself, before the handler starts, is not an attempt: the key is looked at again after about 5 s.

Retries make no exception report. The fifth failure makes the second and last report of the episode, with code `chassis.events.parked_exhausted`; the key then stays parked until it is redriven. The schedule runs from memory: after a restart each key resumes at the wait that follows its stored `attempts`, and a key at five attempts is not scheduled. At start-up a key whose first parked record is an unknown command type is retried at once, before any new record is read (P-11), so a subscriber started with the missing handler clears it.

The gauge `chassis.events.parked` (attribute `subscriber`) reports how many keys the subscriber has parked. Its name is reversible until Phase 6 adopts it.
