# @outer-pale/chassis-http

## 0.13.0

### Patch Changes

- @outer-pale/chassis-core@0.13.0
  - @outer-pale/chassis-db@0.13.0

## 0.12.2

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.12.2
  - @outer-pale/chassis-db@0.12.2

## 0.12.1

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.12.1
  - @outer-pale/chassis-db@0.12.1

## 0.12.0

### Patch Changes

- @outer-pale/chassis-db@0.12.0
  - @outer-pale/chassis-core@0.12.0

## 0.11.0

### Patch Changes

- @outer-pale/chassis-db@0.11.0
  - @outer-pale/chassis-core@0.11.0

## 0.10.0

### Patch Changes

- @outer-pale/chassis-core@0.10.0
  - @outer-pale/chassis-db@0.10.0

## 0.9.0

### Minor Changes

- A request that fails because the database cannot be reached (a refused or dropped connection, Postgres shutting down or starting, too many connections, no pooled connection in time) answers 503 `unavailable` with `retryable: true` and one warning line, instead of a 500 with an exception report until `/readyz` fails (OP-394, review 06-10, L26). The `POST /v1/grants` body schema is closed (`additionalProperties: false`), as the revoke body already was, and both say which fields `permissions` does not read (review 04-17, L20).

### Patch Changes

- @outer-pale/chassis-core@0.9.0
  - @outer-pale/chassis-db@0.9.0

## 0.8.0

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.8.0
  - @outer-pale/chassis-db@0.8.0

## 0.7.0

### Minor Changes

- Logs and traces carry the request's context (OP-392, review findings 08-08 and 08-09). Once the internal token verifies, every later request log line and the request's span carry `tenant` and `correlation_id` (the incoming `x-chassis-correlation-id`, or the request's own id). An exception report carries the request's tenant and correlation id. The outbound client starts one client span per call and sends its `traceparent`, so the target joins the caller's trace. The direct grant and revoke calls to `permissions` send the operation's correlation id, so `relationship.granted` names the same operation as the request. A correlation id the receiver would refuse (from a record made outside the chassis) is left off the direct grant.

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.7.0
  - @outer-pale/chassis-db@0.7.0

## 0.6.0

### Patch Changes

- @outer-pale/chassis-db@0.6.0
  - @outer-pale/chassis-core@0.6.0

## 0.5.1

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-db@0.5.1
  - @outer-pale/chassis-core@0.5.1

## 0.5.0

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.5.0
  - @outer-pale/chassis-db@0.5.0

## 0.4.0

### Patch Changes

- 3409b02: Internal-token verification allows 5 s of clock difference instead of 30 s, so an expired 60 s token is refused within 5 s of its expiry (Harry, 12 Dec 2026, skeleton review).
- @outer-pale/chassis-db@0.4.0
  - @outer-pale/chassis-core@0.4.0

## 0.3.1

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.3.1
  - @outer-pale/chassis-db@0.3.1

## 0.3.0

### Patch Changes

- @outer-pale/chassis-core@0.3.0
  - @outer-pale/chassis-db@0.3.0

## 0.2.1

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.2.1
  - @outer-pale/chassis-db@0.2.1

## 0.2.0

### Patch Changes

- Updated dependencies [ebc67d6]
  - @outer-pale/chassis-core@0.2.0
  - @outer-pale/chassis-db@0.2.0

## 0.1.13

### Patch Changes

- Updated dependencies [24b9c15]
  - @outer-pale/chassis-core@0.1.13
  - @outer-pale/chassis-db@0.1.13

## 0.1.12

### Patch Changes

- 04f6f69: Every chassis service now records `http.server.request.duration` (seconds) for each response, with `http.request.method`, `http.response.status_code` and, for a matched route, `http.route` as the route template. A request the client gave up on is recorded with `error.type: aborted` and no status; `/livez` and `/readyz` are left out. The name is exported as `REQUEST_DURATION`. A test pins that a service started with `--import @outer-pale/chassis-core/register` and no `OTEL_METRICS_EXPORTER` sends it over OTLP with its `service.name` (06-01, OPS-01).
- Updated dependencies [909c818]
- Updated dependencies [c24f490]
- Updated dependencies [04f6f69]
  - @outer-pale/chassis-core@0.1.12
  - @outer-pale/chassis-db@0.1.12

## 0.1.11

### Patch Changes

- @outer-pale/chassis-core@0.1.11
  - @outer-pale/chassis-db@0.1.11

## 0.1.10

### Patch Changes

- `chassis-camel-case-properties` accepts the OAuth 2 token response names `access_token`, `token_type` and `expires_in` (RFC 6749 5.1), which `edge-auth`'s `/v1/service-tokens` returns and the chassis token source reads. Every other snake_case property is still an error.
- @outer-pale/chassis-core@0.1.10
  - @outer-pale/chassis-db@0.1.10

## 0.1.9

### Patch Changes

- The `chassis-path-major` OpenAPI rule accepts `/.well-known/` paths (RFC 8615), such as edge-auth's `/.well-known/jwks.json`, as well as `/v<n>/` paths.
- @outer-pale/chassis-core@0.1.9
  - @outer-pale/chassis-db@0.1.9

## 0.1.8

### Patch Changes

- @outer-pale/chassis-core@0.1.8
  - @outer-pale/chassis-db@0.1.8

## 0.1.7

### Patch Changes

- 42eeb80: Routes now enforce their declared `callers` (a person's token on a `service` route, or a service token on a `person` route, gets 403 `forbidden`). A service caller is a token whose `sub` equals `client_id` and is `svc:<name>`. `acceptsOnBehalfOf` is refused at start-up outside the `permissions` service. On a route that declares it, a service caller's top-level `onBehalfOf` (a person UUID) is removed from the body and set on the request under `Symbol.for("chassis.onBehalfOf")` as `{ id, via }`; `request.caller` is never rewritten. `onBehalfOf` anywhere else gets 400. New exports: `isServiceCaller`, `ON_BEHALF_OF` (OUT-198).
- Updated dependencies [a3f584a]
- Updated dependencies [11fb0cf]
- Updated dependencies [08c53cf]
  - @outer-pale/chassis-core@0.1.7
  - @outer-pale/chassis-db@0.1.7

## 0.1.6

### Patch Changes

- 6408411: chassis-core: `addReadinessCheck(name, check, { informational: true })`; `readinessChecks()` entries carry `informational`. chassis-http: `/readyz` lists a failing informational check under `informational` and never answers 503 for it. chassis-events: `startEvents` connects as `svc-<service>` with the password read from `/run/secrets/chassis/kafka-password`, starts each subscription (retrying while Kafka is down), reports Kafka as an informational readiness check, and stops the consumers on drain; the consumer's span for each record continues the producer's trace from `ce_traceparent`.
- Updated dependencies [0dc0831]
- Updated dependencies [9b20eff]
- Updated dependencies [6184f54]
- Updated dependencies [acb6fbf]
- Updated dependencies [e35e90e]
- Updated dependencies [6408411]
  - @outer-pale/chassis-db@0.1.6
  - @outer-pale/chassis-core@0.1.6

## 0.1.5

### Patch Changes

- Updated dependencies [9a722bf]
  - @outer-pale/chassis-db@0.1.5
  - @outer-pale/chassis-core@0.1.5

## 0.1.4

### Patch Changes

- 9020d37: Declarations v1 gain an optional `database: { poolMax }` field, and `defineService` takes a matching `database` option. A route's `idempotent` becomes `'required' | 'optional' | 'none'`: POST, PUT, PATCH and DELETE routes without it are refused at start-up, and `'none'` is allowed only on none-internal routes or in `permissions`. The declarations still record `idempotent` as a boolean.
- 01bcbab: `setEtag(reply, version)` and `ifMatch(request)`: a read sends a strong `ETag`, and a change without `If-Match` is 428 `precondition-required`, a weak, list, `*` or non-numeric one 412 `precondition-failed`. The error handler answers errors carrying the structural `Symbol.for("chassis.problem")` marker (4xx only) as Problems, and `installDeadline` sets the absolute deadline on `request[Symbol.for("chassis.deadline")]` for `db.tx`. `CHASSIS_PROBLEM` and `CHASSIS_DEADLINE` are exported.
- ab2b25f: Idempotency, read side. `http({ ..., db })` takes an idempotency store (chassis-db's `createIdempotencyStore(db)`); with it, a change route declared `idempotent: 'required'` or `'optional'` checks `Idempotency-Key` (`^[A-Za-z0-9_-]{16,128}$`, else 400). A missing key on a `required` route is 400 `idempotency-key-required`. A stored response for the same tenant, `sub`, `client_id`, route template and key replays with its status, body, `ETag`, `Location` and `Content-Type` and the handler does not run; the same key with a different method, route, params, query or body (canonical SHA-256) is 422 `idempotency-key-reused`. A 2xx response is stored in the handler's own `db.tx` transaction through `Symbol.for("chassis.tx.hooks")` on the request: the value the `db.tx` callback returns is the stored body (jsonb, so a replay is equal JSON). `@outer-pale/chassis-db` is an optional peer dependency of chassis-http and is never imported at run time.
- 5e55416: Idempotency, write side. The key row is now the first statement of the handler's `db.tx` transaction, inserted under `lock_timeout` 100 ms (the setting is read first and restored after). A twin of a still-running request fails the insert with `55P03` and is answered 409 `idempotency-in-progress`; a twin that committed after this request's short read fails it with `23505`, and is answered with the stored response, or 422 `idempotency-key-reused` when the request differs. A 2xx fills in the response on that row; any other response, a throw or a rollback leaves no row, so the key can be used again. `trx.afterCommit` work runs after the commit and before the response on idempotent routes too. A second `db.tx` on one idempotent request throws `SecondTransactionError`. The idempotency store now has `begin`, `complete` and `release` in place of `insert` (the store was not yet released).
- 5234aaa: `/readyz` runs readiness checks registered on the lifecycle (`addReadinessCheck`, `readinessChecks`, the `ReadinessCheck` type) within a 1 s bound each, and answers 503 `{ status, failing: [names] }` when one fails. chassis-db's `databaseReady` and `createDb({ lifecycle, migrations: { serviceDir } })` register a `database` check: the database answers as `<db>_app` and `chassis_migrations` and `pgmigrations` hold every migration file shipped with the code (ahead is fine; nothing is written, so a service never migrates on start-up).
- Updated dependencies [762fea0]
- Updated dependencies [9020d37]
- Updated dependencies [68aca63]
- Updated dependencies [bb0bf62]
- Updated dependencies [ab2b25f]
- Updated dependencies [5e55416]
- Updated dependencies [5234aaa]
- Updated dependencies [2fdc826]
  - @outer-pale/chassis-db@0.1.4
  - @outer-pale/chassis-core@0.1.4

## 0.1.3

### Patch Changes

- Add the `none-internal` route kind, allowed only in a service named `edge-auth`, and `mintAccessToken` with RSA test keys for Keycloak-like tokens. `conformance()` skips token checks on `none-internal` routes with a stated reason.
- @outer-pale/chassis-core@0.1.3

## 0.1.2

### Patch Changes

- OpenAPI 3.1 export (`chassis openapi export`, `exportOpenApi`) with the platform Spectral ruleset shipped as `@outer-pale/chassis-http/contract/spectral.yaml`, the `contract` gates of `release.yml` (export and diff, oasdiff breaking, Spectral), and `conformance(service, { routes })` in chassis-testing with six named identity, Problem and deadline checks.
- 9ffb913: Request deadline: `x-chassis-budget-ms` (0 included) and the route's `timeoutMs` become an abort signal (`requestSignal`), and a spent budget answers 504 `deadline-exceeded` without calling the handler. Signed `pageToken` helpers (`encodePageToken`, `decodePageToken`); a tampered token answers 400.
- a8a6f79: Internal-token verification in `http()` (a required `auth` option, `AuthSettings`, `InternalTokenClaims`, a frozen `request.caller`) and the test token minter and JWKS server in `chassis-testing`.
- 7a9d205: RFC 9457 Problem responses for every error, with the type base `https://outer-pale.github.io/set-piece-project/problems/`, and one exception report per unknown handler failure.
- Updated dependencies
  - @outer-pale/chassis-core@0.1.2

## 0.1.1

### Patch Changes

- Chassis-core gains the service lifecycle, SIGTERM drain, `defineService`, the `chassis` command and `createLifecycle`. Chassis-http gains `http()`, the Fastify 5 preset with schema-checked routes, `/livez` and `/readyz` and a drain that waits for requests in progress.
- Updated dependencies
  - @outer-pale/chassis-core@0.1.1

## 0.1.0

### Minor Changes

- First release: the eight chassis packages at 0.1.0.
