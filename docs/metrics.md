# Chassis metric catalogue

Every metric a chassis package registers, with its name, instrument, unit and attributes (06-03, OPS-01, OPS-02).
The Phase 6 alert rules and the per-service dashboard read these names. `packages/chassis-core/test/metric-catalogue.test.ts`
compares this table with the instruments in `packages/*/src`, so a metric added, renamed or changed without this table
fails the test.

Services export them over OTLP (`@outer-pale/chassis-core/register`). The Prometheus column is the name otel-lgtm's
Prometheus gives by default: dots become underscores, a unit of seconds adds `_seconds`, a counter adds `_total`, and a
unit in braces adds nothing. Every series carries `job` set from the service's `service.name` (`OTEL_SERVICE_NAME`). otel-lgtm's own Prometheus config also promotes `service.name` to a `service_name` label; a platform that mounts its own `prometheus.yaml` loses that label unless it keeps `otlp.promote_resource_attributes`.

| Name | Instrument | Unit | Attributes | Package | Prometheus | Read by |
|------|------------|------|------------|---------|------------|---------|
| `http.server.request.duration` | histogram | `s` | `http.request.method`, `http.response.status_code`, `http.route` (the route template, absent on 404), `error.type` (`aborted` when the client gave up; no status then) | chassis-http | `http_server_request_duration_seconds` (`_bucket`, `_sum`, `_count`) | Dashboard: request rate, errors, duration. `/livez` and `/readyz` are not recorded. |
| `http.client.request.duration` | histogram | `s` | `http.request.method`, `server.address` (the target name, such as `permissions`), `http.response.status_code` (absent when no answer came), `error.type` (the status for an answer of 400 or more; with no usable answer, `UpstreamError`, `OutboundUnavailable` or `OutboundDeadline`) | chassis-core | `http_client_request_duration_seconds` (`_bucket`, `_sum`, `_count`) | Dashboard: rate, errors and duration of calls out. One record per call, retries included. |
| `nodejs.eventloop.delay.p99` | observable gauge | `s` | none | chassis-core | `nodejs_eventloop_delay_p99_seconds` | Dashboard: the first sign of an overloaded process. The 99th percentile over a window that restarts every `OTEL_METRIC_EXPORT_INTERVAL` (default 60 s), sampled every 20 ms, started by `@outer-pale/chassis-core/register`. |
| `chassis.outbound.breaker.state` | observable gauge | `{state}` | `target` | chassis-core | `chassis_outbound_breaker_state` | Breaker-open alert. 0 closed, 1 open, 2 half-open; the rule tests `!= 0`, because a broken target reads 1 for at most `halfOpenAfterMs` per opening. |
| `db.client.connection.count` | observable up-down counter | `{connection}` | `db.client.connection.pool.name` (`<db>_app` or `<db>_owner`), `db.client.connection.state` (`idle`, `used`) | chassis-db | `db_client_connection_count` | Dashboard: pool usage. Used at the pool maximum means the pool is the bottleneck. |
| `db.client.connection.pending_requests` | observable up-down counter | `{request}` | `db.client.connection.pool.name` | chassis-db | `db_client_connection_pending_requests` | Dashboard: callers waiting for a connection, the first sign of a database bottleneck. |
| `chassis.events.parked` | observable gauge | `{key}` | `subscriber` | chassis-events | `chassis_events_parked` | Dashboard. Keys with at least one parked record; the parked-messages alert is Phase 7. |
| `chassis.authz.check.duration` | histogram | `s` | `chassis.authz.operation` (`check`, `batch-check`, `list-objects`), `error.type` (the Problem code on failure) | chassis-authz | `chassis_authz_check_duration_seconds` (`_bucket`, `_sum`, `_count`) | Dashboard: permission check duration at OpenFGA. Writes and `validate` are not checks and are not recorded. |
| `chassis.authz.refusals` | counter | `{refusal}` | `action`, `service` | chassis-authz | `chassis_authz_refusals_total` | Dashboard. Refused checks not written as audit records, because one was written for the same actor, action and object in the last minute. |

## Naming

- An OpenTelemetry semantic-conventions name where one exists (`http.server.request.duration`).
- Otherwise `chassis.<package>.<what>`, lower case with dots, and the unit in UCUM form (`s`, or a count in braces).
- A name is part of the chassis contract: alert rules and dashboards depend on it. Renaming one is a breaking change.
