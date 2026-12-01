# @outer-pale/chassis-core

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
