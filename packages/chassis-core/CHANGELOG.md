# @outer-pale/chassis-core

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
