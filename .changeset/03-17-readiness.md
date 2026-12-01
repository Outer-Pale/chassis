---
"@outer-pale/chassis-core": patch
"@outer-pale/chassis-http": patch
"@outer-pale/chassis-db": patch
---

`/readyz` runs readiness checks registered on the lifecycle (`addReadinessCheck`, `readinessChecks`, the `ReadinessCheck` type) within a 1 s bound each, and answers 503 `{ status, failing: [names] }` when one fails. chassis-db's `databaseReady` and `createDb({ lifecycle, migrations: { serviceDir } })` register a `database` check: the database answers as `<db>_app` and `chassis_migrations` and `pgmigrations` hold every migration file shipped with the code (ahead is fine; nothing is written, so a service never migrates on start-up).
