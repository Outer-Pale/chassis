---
"@outer-pale/chassis-events": patch
---

`subscribe(...)` now parks instead of holding. A record whose handler fails is parked in a fresh transaction (`chassis_parked`, no inbox row, delivery row deleted); later records of the same key are appended behind it under a per-key advisory lock without running the handler, while other keys keep flowing. A record on its third delivery with no outcome is parked without running the handler (inbox checked first). An unknown command type and a payload that fails its schema are parked at once. One exception report is written at a record's first park (new optional `reportLogger` on `SubscribeOptions`, context kind `message`). When parking itself fails the consumer holds the record and retries with backoff: no offset is committed past an unresolved record. New codes `chassis.events.parked`, `unknown_command_parked`, `schema_invalid_parked` and `parking_failed`, documented in `etc/event-codes.md`.
