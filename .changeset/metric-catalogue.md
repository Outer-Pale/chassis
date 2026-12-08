---
"@outer-pale/chassis-events": patch
---

The chassis metric names are settled and listed in `docs/metrics.md`: `http.server.request.duration`, `chassis.outbound.breaker.state`, `chassis.events.parked` (kept as it is) and `chassis.authz.refusals`, with their units, attributes and Prometheus names. A test fails when the table and the instruments in the packages differ (06-03).
