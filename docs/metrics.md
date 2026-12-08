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
| `chassis.outbound.breaker.state` | observable gauge | `{state}` | `target` | chassis-core | `chassis_outbound_breaker_state` | Breaker-open alert. 0 closed, 1 open, 2 half-open; the rule tests `!= 0`, because a broken target reads 1 for at most `halfOpenAfterMs` per opening. |
| `chassis.events.parked` | observable gauge | `{key}` | `subscriber` | chassis-events | `chassis_events_parked` | Dashboard. Keys with at least one parked record; the parked-messages alert is Phase 7. |
| `chassis.authz.refusals` | counter | `{refusal}` | `action`, `service` | chassis-authz | `chassis_authz_refusals_total` | Dashboard. Refused checks not written as audit records, because one was written for the same actor, action and object in the last minute. |

## Naming

- An OpenTelemetry semantic-conventions name where one exists (`http.server.request.duration`).
- Otherwise `chassis.<package>.<what>`, lower case with dots, and the unit in UCUM form (`s`, or a count in braces).
- A name is part of the chassis contract: alert rules and dashboards depend on it. Renaming one is a breaking change.
