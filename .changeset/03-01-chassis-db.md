---
"@outer-pale/chassis-db": patch
"@outer-pale/chassis-testing": patch
---

chassis-db gets its first surface: `dbName`, `DbSettings`, `createDb` (a pooled connection as `<db>_app`, named after the service) and `db.tx`, which sets the verified caller's tenant and the request's remaining time as the statement timeout for one transaction only. chassis-testing gets `startTestPostgres`, a postgres:18 Testcontainer with `<db>_owner` and `<db>_app` roles per service.
