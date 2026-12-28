# @outer-pale/chassis-db

## 0.13.0

### Patch Changes

- @outer-pale/chassis-core@0.13.0

## 0.12.2

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.12.2

## 0.12.1

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.12.1

## 0.12.0

### Patch Changes

- @outer-pale/chassis-core@0.12.0

## 0.11.0

### Patch Changes

- @outer-pale/chassis-core@0.11.0

## 0.10.0

### Patch Changes

- @outer-pale/chassis-core@0.10.0

## 0.9.0

### Patch Changes

- @outer-pale/chassis-core@0.9.0

## 0.8.0

### Minor Changes

- ADR 0018's missing chassis metrics (OP-393, review findings 06-11 and 08-11): `http.client.request.duration` for every outbound call, `chassis.authz.check.duration` for checks, batch checks and lists at OpenFGA, `db.client.connection.count` and `db.client.connection.pending_requests` for each pool, and `nodejs.eventloop.delay.p99`, started by `@outer-pale/chassis-core/register`. `docs/metrics.md` lists them.

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.8.0

## 0.7.0

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.7.0

## 0.6.0

### Patch Changes

- @outer-pale/chassis-core@0.6.0

## 0.5.1

### Patch Changes

- `databaseReady` opens its own short-lived connection for each check instead of taking one from the request pool, so a pool busy with healthy requests no longer reports the database as failing (M3). At most one such connection is open at a time; count it in the database's connection budget.
- @outer-pale/chassis-core@0.5.1

## 0.5.0

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.5.0

## 0.4.0

### Patch Changes

- @outer-pale/chassis-core@0.4.0

## 0.3.1

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.3.1

## 0.3.0

### Patch Changes

- @outer-pale/chassis-core@0.3.0

## 0.2.1

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.2.1

## 0.2.0

### Patch Changes

- Updated dependencies [ebc67d6]
  - @outer-pale/chassis-core@0.2.0

## 0.1.13

### Patch Changes

- Updated dependencies [24b9c15]
  - @outer-pale/chassis-core@0.1.13

## 0.1.12

### Patch Changes

- c24f490: A service no longer crashes when Postgres drops a checked-out connection between queries, as it can while Postgres restarts. Every pooled client now has an `error` listener; the error still fails that client's next query, and the pool drops the client on release. A new test stops and starts Postgres under a running service: `/readyz` answers 503 while it is down and 200 again within 15 s, with the same process and pool (S5 "Postgres down", 06-04).
- Updated dependencies [909c818]
- Updated dependencies [04f6f69]
  - @outer-pale/chassis-core@0.1.12

## 0.1.11

### Patch Changes

- @outer-pale/chassis-core@0.1.11

## 0.1.10

### Patch Changes

- @outer-pale/chassis-core@0.1.10

## 0.1.9

### Patch Changes

- @outer-pale/chassis-core@0.1.9

## 0.1.8

### Patch Changes

- @outer-pale/chassis-core@0.1.8

## 0.1.7

### Patch Changes

- Updated dependencies [a3f584a]
- Updated dependencies [11fb0cf]
- Updated dependencies [08c53cf]
  - @outer-pale/chassis-core@0.1.7

## 0.1.6

### Patch Changes

- 0dc0831: chassis-db: migration 0002_events.sql adds chassis_outbox, chassis_heartbeat, chassis_inbox, chassis_parked and chassis_delivery, the chassis_outbox_pub publication, the `<db>_cdc` grants and the app-role revokes. chassis-testing: `startTestPostgres({ logical })`, a `<db>_cdc` role per service, and the five tables in the tenancy global list.
- 6184f54: chassis-db: `createDb({ extensions })` lets an extension add methods to every `db.tx` transaction and veto its commit; `trx.create` inserts at version 1; each create, change and delete is recorded in a per-transaction results list; `advanceVersion` gives a second event for one change the next version; `db.session` lends one pooled connection; `migrateData` is the per-tenant data-migration helper.
- Updated dependencies [9b20eff]
- Updated dependencies [acb6fbf]
- Updated dependencies [e35e90e]
- Updated dependencies [6408411]
  - @outer-pale/chassis-core@0.1.6

## 0.1.5

### Patch Changes

- 9a722bf: `TxContext` no longer declares a symbol index signature, so a Fastify request (or any object with a `caller`) can be passed to `db.tx` without a cast. The deadline and transaction-hook symbols are still read from the context at run time.
- @outer-pale/chassis-core@0.1.5

## 0.1.4

### Patch Changes

- 762fea0: chassis-db gets its first surface: `dbName`, `DbSettings`, `createDb` (a pooled connection as `<db>_app`, named after the service) and `db.tx`, which sets the verified caller's tenant and the request's remaining time as the statement timeout for one transaction only. chassis-testing gets `startTestPostgres`, a postgres:18 Testcontainer with `<db>_owner` and `<db>_app` roles per service.
- 68aca63: `chassis migrate` runs a service's migrations as `<db>_owner`: first chassis-db's own files (tracked in `chassis_migrations`, the first creates `chassis_idempotency`), then the service's `migrations/` (tracked in `pgmigrations`). It then takes insert, update, delete and truncate on both tracking tables away from `<db>_app`. A database ahead of the code succeeds and changes nothing, a diverged history fails (`MigrationDivergedError`), a database behind gets the missing files. Each transactional file runs with `lock_timeout` 5s and a `statement_timeout`; a file marked `-- chassis:no-transaction` runs alone and holds one statement. chassis-db exports `migrate`, `migrateOptionsFromEnv` and `MigrationDivergedError`.
- bb0bf62: `db.tx` gives its transaction `change`, `delete` and `afterCommit`. `defineAggregate({ type, table })` describes a versioned aggregate. `trx.change(agg, id, version, fn, options?)` checks and increments the version in one `UPDATE ... WHERE version = $n RETURNING`: a stale version throws `VersionConflictError` (412 `precondition-failed`, retryable) and a missing row, or another tenant's, throws `NotFoundError` (404 `not-found`); both carry the `chassis.problem` marker. `trx.delete` is a change that reports `version + 1`. A second aggregate in one transaction throws `SecondAggregateError` unless `{ reason }` says why. `trx.afterCommit(fn)` runs after commit and before `db.tx` resolves, never on rollback.
- ab2b25f: Idempotency, read side. `http({ ..., db })` takes an idempotency store (chassis-db's `createIdempotencyStore(db)`); with it, a change route declared `idempotent: 'required'` or `'optional'` checks `Idempotency-Key` (`^[A-Za-z0-9_-]{16,128}$`, else 400). A missing key on a `required` route is 400 `idempotency-key-required`. A stored response for the same tenant, `sub`, `client_id`, route template and key replays with its status, body, `ETag`, `Location` and `Content-Type` and the handler does not run; the same key with a different method, route, params, query or body (canonical SHA-256) is 422 `idempotency-key-reused`. A 2xx response is stored in the handler's own `db.tx` transaction through `Symbol.for("chassis.tx.hooks")` on the request: the value the `db.tx` callback returns is the stored body (jsonb, so a replay is equal JSON). `@outer-pale/chassis-db` is an optional peer dependency of chassis-http and is never imported at run time.
- 5e55416: Idempotency, write side. The key row is now the first statement of the handler's `db.tx` transaction, inserted under `lock_timeout` 100 ms (the setting is read first and restored after). A twin of a still-running request fails the insert with `55P03` and is answered 409 `idempotency-in-progress`; a twin that committed after this request's short read fails it with `23505`, and is answered with the stored response, or 422 `idempotency-key-reused` when the request differs. A 2xx fills in the response on that row; any other response, a throw or a rollback leaves no row, so the key can be used again. `trx.afterCommit` work runs after the commit and before the response on idempotent routes too. A second `db.tx` on one idempotent request throws `SecondTransactionError`. The idempotency store now has `begin`, `complete` and `release` in place of `insert` (the store was not yet released).
- 5234aaa: `/readyz` runs readiness checks registered on the lifecycle (`addReadinessCheck`, `readinessChecks`, the `ReadinessCheck` type) within a 1 s bound each, and answers 503 `{ status, failing: [names] }` when one fails. chassis-db's `databaseReady` and `createDb({ lifecycle, migrations: { serviceDir } })` register a `database` check: the database answers as `<db>_app` and `chassis_migrations` and `pgmigrations` hold every migration file shipped with the code (ahead is fine; nothing is written, so a service never migrates on start-up).
- Updated dependencies [9020d37]
- Updated dependencies [68aca63]
- Updated dependencies [5234aaa]
- Updated dependencies [2fdc826]
  - @outer-pale/chassis-core@0.1.4

## 0.1.3

No changes in this release.

## 0.1.2

No changes in this release.

## 0.1.1

No changes in this release.

## 0.1.0

### Minor Changes

- First release: the eight chassis packages at 0.1.0.
