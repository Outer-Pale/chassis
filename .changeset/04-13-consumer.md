---
"@outer-pale/chassis-events": patch
"@outer-pale/chassis-testing": patch
---

`chassis-events` gains `subscribe(...)`: one serial consumer per subscriber on `@platformatic/kafka` with autocommit off. Each record has its delivery count written in its own transaction, then runs in `db.tx` with the record's tenant and a message context, skips a record already in `chassis_inbox`, writes its inbox row and clears its delivery row in the handler's transaction, and only then commits the Kafka offset. A failing record is retried in place and nothing after it is read (the client has no seek or per-partition pause). `chassis-testing` gains `startTestKafka()` (`apache/kafka:4.4.0` as a `GenericContainer`).
