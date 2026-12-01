---
"@outer-pale/chassis-core": patch
---

chassis-core: `createOutbound({ targets, report })`, the outbound client. One undici `Pool` and one S-1 breaker per named target; the breaker is always on. It opens when more than 50% of the calls in a 10 s window fail (at least 20 calls), stays open 5 s, then lets one probe through. Network errors, 502, 503 and 504 count; a 4xx never does. An open breaker makes no network call and throws `OutboundUnavailable` (`retryable: true`), with one `report` per opening; a spent time budget throws `OutboundDeadline` with no call. New runtime dependencies: `undici` 8.13.1 and `cockatiel` 4.0.0 (exact pins).
