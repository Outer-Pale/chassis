---
"@outer-pale/chassis-events": patch
"@outer-pale/chassis-testing": patch
---

`chassis-events` gains `events(...)` and `defineEvent`: a `db.tx` extension that adds `trx.publish(result, type, payload)`, which writes one outbox row with the topic, version, tenant, actor, correlation, cause and trace set by the chassis, refuses undeclared types and invalid payloads before any insert, takes consecutive versions for several events per change, and fails a transaction that changes without publishing (A-6). `chassis-testing` gains `readOutbox` and `assertOutbox` (E7-W-1, E7-W-5 to E7-W-9, E7-W-12, E7-C-16).
