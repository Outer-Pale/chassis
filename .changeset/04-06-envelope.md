---
"@outer-pale/chassis-events": patch
---

`chassis-events` exports the event envelope (a TypeBox schema checked against the official CloudEvents schema), the `ce_type`, `ce_dataschema` and topic formatters that set every identity the outbox carries, and `buildHeaders`, `toKafkaHeaders` and `readHeaders` for the `ce_*` Kafka headers (E7-W-5, E7-W-10, E7-W-11, E7-W-14).
