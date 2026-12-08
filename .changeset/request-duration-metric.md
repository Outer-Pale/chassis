---
"@outer-pale/chassis-http": patch
"@outer-pale/chassis-core": patch
---

Every chassis service now records `http.server.request.duration` (seconds) for each response, with `http.request.method`, `http.response.status_code` and, for a matched route, `http.route` as the route template. A request the client gave up on is recorded with `error.type: aborted` and no status; `/livez` and `/readyz` are left out. The name is exported as `REQUEST_DURATION`. A test pins that a service started with `--import @outer-pale/chassis-core/register` and no `OTEL_METRICS_EXPORTER` sends it over OTLP with its `service.name` (06-01, OPS-01).
