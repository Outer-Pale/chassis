---
"@outer-pale/chassis-events": patch
---

`subscribe(...)` now runs the receive-side checks of design checkpoint 4.2 before any handler, inbox or parking step. Step 1a drops a record whose `ce_source` is not the topic's service, whose `ce_type` does not belong to the topic's service and aggregate, or (on `cmd.<me>`) whose sender is not declared in `platform/index.json` or whose type names another target. Step 1b skips an event or audit type the subscriber does not handle. Step 1c checks the payload against the highest installed revision of the type's major: unknown extra fields pass, a missing or mistyped required field is held. Each drop and skip writes one log line with a stable `chassis.events.*` code (`EVENT_CODES`, documented in `etc/event-codes.md`) and ids only, never the payload. `handlers` is now a list of `{ topic, type, handle, schemas }`, chosen by (topic, type); `platformIndex` is required for `cmd.` topics.
