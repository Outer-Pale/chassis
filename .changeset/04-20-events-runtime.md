---
"@outer-pale/chassis-core": patch
"@outer-pale/chassis-http": patch
"@outer-pale/chassis-events": patch
---

chassis-core: `addReadinessCheck(name, check, { informational: true })`; `readinessChecks()` entries carry `informational`. chassis-http: `/readyz` lists a failing informational check under `informational` and never answers 503 for it. chassis-events: `startEvents` connects as `svc-<service>` with the password read from `/run/secrets/chassis/kafka-password`, starts each subscription (retrying while Kafka is down), reports Kafka as an informational readiness check, and stops the consumers on drain; the consumer's span for each record continues the producer's trace from `ce_traceparent`.
