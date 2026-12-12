---
"@outer-pale/chassis-events": minor
"@outer-pale/chassis-testing": minor
---

Consumer and contract fixes from the December 2026 skeleton review:

- A retry counts its attempt before it runs, so a crash mid-handler still moves toward parking (M8).
- A restarted subscription stops the old one first, so its retry timers don't run twice (M9).
- A final refusal on a retry, on redrive or in `outsideTransaction` mode drops the record with its audit instead of parking it (L10).
- Error text is stripped of NUL bytes before it is stored (L11).
- `trx.publish` refuses a payload over `MAX_PAYLOAD_BYTES` (600 000 bytes) at write time with `PayloadTooLargeError`, instead of the connector failing later (M11).
- `compareRevisions` also checks that a reader on the old revision accepts what the new one writes, so a relaxed constraint is breaking (M10).
