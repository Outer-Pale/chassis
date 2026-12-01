---
"@outer-pale/chassis-events": patch
---

Parked keys are now retried by a timer: after 1 s, 5 s, 30 s and 2 min, each with 20% jitter, five attempts in all counted in `chassis_parked.attempts`. Each attempt is one transaction in the record's tenant under the per-key lock, checks the inbox first, and works through the key's parked records in the order they were parked. Retries make no exception report; when the attempts run out the key stays parked and one more report is made, with the new code `chassis.events.parked_exhausted`. A key parked as an unknown command type is retried at subscriber start-up (P-11). New observable gauge `chassis.events.parked` (attribute `subscriber`) reports parked keys. New optional `retries` on `SubscribeOptions` (`RetryOptions`: `clock`, `random`), and exported `RETRY_SCHEDULE_MS`, `MAX_ATTEMPTS`, `RETRY_JITTER`, `RetryClock`.
