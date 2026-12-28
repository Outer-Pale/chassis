# @outer-pale/chassis-core

## 0.13.0

No changes in this release.

## 0.12.2

### Patch Changes

- No package code changes. The reusable `release.yml` gives the attestation push the ghcr login in `~/.docker/config.json`, which `actions/attest-build-provenance` reads instead of `DOCKER_CONFIG`; since 0.12.1 every published release image failed at that step. Services that call `release.yml` move to `@v0.12.2`.

## 0.12.1

### Patch Changes

- No package code changes. The reusable `release.yml` now pulls from Docker Hub anonymously, because the GitHub runner's built-in Docker Hub login is refused since 16 Dec 2026. Services that call `release.yml` move to `@v0.12.1` to pick that up.

## 0.12.0

No changes in this release.

## 0.11.0

No changes in this release.

## 0.10.0

No changes in this release.

## 0.9.0

No changes in this release.

## 0.8.0

### Minor Changes

- ADR 0018's missing chassis metrics (OP-393, review findings 06-11 and 08-11): `http.client.request.duration` for every outbound call, `chassis.authz.check.duration` for checks, batch checks and lists at OpenFGA, `db.client.connection.count` and `db.client.connection.pending_requests` for each pool, and `nodejs.eventloop.delay.p99`, started by `@outer-pale/chassis-core/register`. `docs/metrics.md` lists them.

## 0.7.0

### Minor Changes

- Logs and traces carry the request's context (OP-392, review findings 08-08 and 08-09). Once the internal token verifies, every later request log line and the request's span carry `tenant` and `correlation_id` (the incoming `x-chassis-correlation-id`, or the request's own id). An exception report carries the request's tenant and correlation id. The outbound client starts one client span per call and sends its `traceparent`, so the target joins the caller's trace. The direct grant and revoke calls to `permissions` send the operation's correlation id, so `relationship.granted` names the same operation as the request. A correlation id the receiver would refuse (from a record made outside the chassis) is left off the direct grant.

## 0.6.0

No changes in this release.

## 0.5.1

No changes in this release.

## 0.5.0

### Minor Changes

- The S-1 breaker opens when 50% or more of the calls in the last 10 s fail (Harry, 12 Dec 2026), counts only the calls of the last 10 s however quiet the target was, and accepts a threshold of 1 and a `minimumRps` of 0 (skeleton review L14). It replaces cockatiel's `SamplingBreaker` with a small time window of its own.

## 0.4.0

No changes in this release.

## 0.3.1

### Patch Changes

- Template only (no package change): the example routes ask `can_change` on change and delete, and every check runs before `db.tx` through `authz.requireStored`, or `which()` for the list (skeleton review H1, H2, M17). Released so services can record the template version they copy (`_commit: v0.3.1`).

## 0.3.0

No changes in this release.

## 0.2.1

### Patch Changes

- The template's `chassis:version` script moves to the top of `scripts`. Next to `check`, it conflicted in `copier update` with any service that had changed the lines below it (edge-auth and permissions), so Renovate's 0.2.0 PR could not apply it without a hand edit (plan 07-14).

## 0.2.0

### Minor Changes

- ebc67d6: `chassis version` prints the installed chassis version, and the service template gains a `chassis:version` script that runs it (plan 07-13: the one package change and the one template change of the 0.2.0 upgrade proof).

## 0.1.13

### Patch Changes

- 24b9c15: The service template's `copier.yml` moves to the repository root with `_subdirectory: template`, so Copier can read the template straight from a chassis git tag (`copier copy gh:Outer-Pale/chassis --vcs-ref v<version>`) and `copier update` can run in Setpiece's Renovate PRs (plan 07-12). The rendered files are unchanged.

## 0.1.12

### Patch Changes

- 909c818: The S-1 breaker now reports its state for each outbound target in the gauge `chassis.outbound.breaker.state` (exported as `BREAKER_STATE_GAUGE`): 0 closed, 1 open, 2 half-open. Once `halfOpenAfterMs` has passed it reads half-open, because the next call would be let through as a probe. The once-per-opening log report is unchanged, and `close()` stops observing the client's targets (06-02, OPS-02).
- 04f6f69: Every chassis service now records `http.server.request.duration` (seconds) for each response, with `http.request.method`, `http.response.status_code` and, for a matched route, `http.route` as the route template. A request the client gave up on is recorded with `error.type: aborted` and no status; `/livez` and `/readyz` are left out. The name is exported as `REQUEST_DURATION`. A test pins that a service started with `--import @outer-pale/chassis-core/register` and no `OTEL_METRICS_EXPORTER` sends it over OTLP with its `service.name` (06-01, OPS-01).

## 0.1.11

No changes in this release.

## 0.1.10

No changes in this release.

## 0.1.9

No changes in this release.

## 0.1.8

No changes in this release.

## 0.1.7

### Patch Changes

- a3f584a: Declarations v1 accept `calls` as service names (the `maxItems: 0` pin is gone), gain the optional `authz` block (model module and relations with a `sensitive` flag) and the optional route field `acceptsOnBehalfOf`. `defineService({ authz })` exports `calls` and the block, and refuses an authz registration whose events declaration has no `permissions` command target (OUT-198).
- 11fb0cf: chassis-core: `createOutbound({ targets, report })`, the outbound client. One undici `Pool` and one S-1 breaker per named target; the breaker is always on. It opens when more than 50% of the calls in a 10 s window fail (at least 20 calls), stays open 5 s, then lets one probe through. Network errors, 502, 503 and 504 count; a 4xx never does. An open breaker makes no network call and throws `OutboundUnavailable` (`retryable: true`), with one `report` per opening; a spent time budget throws `OutboundDeadline` with no call. New runtime dependencies: `undici` 8.13.1 and `cockatiel` 4.0.0 (exact pins).
- 08c53cf: chassis-core: the outbound client is complete. `OutboundSettings` (exported, with `TargetSettings`) names `openfga`, `permissions` and `edgeAuth` as fixed keys plus a `default` block, each with `breaker { threshold 0.5, windowMs 10000, minimumRps 2, halfOpenAfterMs 5000 }`, `bulkhead 32` and `retries 2`; `config describe` prints them and `OUTBOUND__OPENFGA__BREAKER__THRESHOLD` and its siblings override them. `createOutbound({ targets, settings, report })` builds each target from its block. Retries sit outside the breaker: at most `retries`, only for GET, HEAD, PUT or a call with an `Idempotency-Key`, only after a network error, 502, 503, 504 or a 429 with `Retry-After`, never after a Problem with `retryable: false` or with no time budget left, with full jitter and a per-target budget of 10% of calls. A bulkhead of 32 per target refuses the next concurrent call with `OutboundUnavailable` and no network call; each call is held to its remaining budget minus 50 ms. `UpstreamError` gains `retryable`. New: `serviceTokens({ outbound, service, secret })` gets 60 s service-context tokens from edge-auth's `POST /v1/service-tokens` over the `edgeAuth` target with HTTP Basic, cached per audience and tenant until 5 s before expiry.

## 0.1.6

### Patch Changes

- 9b20eff: Declarations v1 gain the optional `events` block, `defineService({ events })` exports it, and `readPlatformIndex` reads the generated `platform/index.json`. A service that subscribes to its own `cmd.<service>` topic refuses to start without it (OUT-197).
- acb6fbf: `chassis declarations export` also writes each declared event, command and audit schema to `schemas/<type>/<rev>.json` (JSON Schema 2020-12, open content model, refused otherwise) and `asyncapi.yaml` (AsyncAPI 3.1). `defineService({ events })` types may carry a `schema`, which declarations.json leaves out (OUT-197).
- e35e90e: Parked records can now be redriven and discarded from the command line, never over HTTP. `chassis-redrive [--service <main>] [--wiring <file>] <subscriber> <key>` (the package's `bin/redrive.js`) handles a key's parked records in the order they were parked, each in its own transaction in the record's tenant under the per-key lock, inbox first, and stops at the first record that fails; a consumer taking a new record of the key meanwhile waits for the record in hand and parks behind what is left. `chassis events discard <subscriber> <key> [--reason <text>]` removes the key's first parked record and writes `<service>.audit.discard.v1` in the same transaction. Both load `--wiring` (default `src/redrive-wiring.ts`), a module exporting `wiring`: `{ db, handlers, close? }`, or a function returning it. New exports `redrive`, `discard`, `loadWiring` and their option and result types; `chassis events discard` finds `@outer-pale/chassis-events` in the service itself, so chassis-core gains no dependency.
- 6408411: chassis-core: `addReadinessCheck(name, check, { informational: true })`; `readinessChecks()` entries carry `informational`. chassis-http: `/readyz` lists a failing informational check under `informational` and never answers 503 for it. chassis-events: `startEvents` connects as `svc-<service>` with the password read from `/run/secrets/chassis/kafka-password`, starts each subscription (retrying while Kafka is down), reports Kafka as an informational readiness check, and stops the consumers on drain; the consumer's span for each record continues the producer's trace from `ce_traceparent`.

## 0.1.5

No changes in this release.

## 0.1.4

### Patch Changes

- 9020d37: Declarations v1 gain an optional `database: { poolMax }` field, and `defineService` takes a matching `database` option. A route's `idempotent` becomes `'required' | 'optional' | 'none'`: POST, PUT, PATCH and DELETE routes without it are refused at start-up, and `'none'` is allowed only on none-internal routes or in `permissions`. The declarations still record `idempotent` as a boolean.
- 68aca63: `chassis migrate` runs a service's migrations as `<db>_owner`: first chassis-db's own files (tracked in `chassis_migrations`, the first creates `chassis_idempotency`), then the service's `migrations/` (tracked in `pgmigrations`). It then takes insert, update, delete and truncate on both tracking tables away from `<db>_app`. A database ahead of the code succeeds and changes nothing, a diverged history fails (`MigrationDivergedError`), a database behind gets the missing files. Each transactional file runs with `lock_timeout` 5s and a `statement_timeout`; a file marked `-- chassis:no-transaction` runs alone and holds one statement. chassis-db exports `migrate`, `migrateOptionsFromEnv` and `MigrationDivergedError`.
- 5234aaa: `/readyz` runs readiness checks registered on the lifecycle (`addReadinessCheck`, `readinessChecks`, the `ReadinessCheck` type) within a 1 s bound each, and answers 503 `{ status, failing: [names] }` when one fails. chassis-db's `databaseReady` and `createDb({ lifecycle, migrations: { serviceDir } })` register a `database` check: the database answers as `<db>_app` and `chassis_migrations` and `pgmigrations` hold every migration file shipped with the code (ahead is fine; nothing is written, so a service never migrates on start-up).
- 2fdc826: `chassisVersion` is read from chassis-core's own package.json instead of a constant that still said 0.1.0, so the declarations a service exports record the chassis version it really runs.

## 0.1.3

No changes in this release.

## 0.1.2

### Patch Changes

- OpenAPI 3.1 export (`chassis openapi export`, `exportOpenApi`) with the platform Spectral ruleset shipped as `@outer-pale/chassis-http/contract/spectral.yaml`, the `contract` gates of `release.yml` (export and diff, oasdiff breaking, Spectral), and `conformance(service, { routes })` in chassis-testing with six named identity, Problem and deadline checks.

## 0.1.1

### Patch Changes

- Chassis-core gains the service lifecycle, SIGTERM drain, `defineService`, the `chassis` command and `createLifecycle`. Chassis-http gains `http()`, the Fastify 5 preset with schema-checked routes, `/livez` and `/readyz` and a drain that waits for requests in progress.

## 0.1.0

### Minor Changes

- First release: the eight chassis packages at 0.1.0.
