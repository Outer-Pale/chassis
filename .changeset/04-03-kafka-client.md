---
"@outer-pale/chassis-events": patch
"@outer-pale/chassis-eslint-config": patch
---

`chassis-events` depends on `@platformatic/kafka` 2.19.0 (exact) and has a test script; the shared lint config fails on `@platformatic/kafka`, `kafkajs` and `node-rdkafka` imports, so only `chassis-events` talks to Kafka (E7-C-12).
