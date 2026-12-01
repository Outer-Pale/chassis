---
"@outer-pale/chassis-core": patch
"@outer-pale/chassis-db": patch
---

`chassis migrate` runs a service's migrations as `<db>_owner`: first chassis-db's own files (tracked in `chassis_migrations`, the first creates `chassis_idempotency`), then the service's `migrations/` (tracked in `pgmigrations`). It then takes insert, update, delete and truncate on both tracking tables away from `<db>_app`. A database ahead of the code succeeds and changes nothing, a diverged history fails (`MigrationDivergedError`), a database behind gets the missing files. Each transactional file runs with `lock_timeout` 5s and a `statement_timeout`; a file marked `-- chassis:no-transaction` runs alone and holds one statement. chassis-db exports `migrate`, `migrateOptionsFromEnv` and `MigrationDivergedError`.
