---
"@outer-pale/chassis-testing": patch
---

`conformance()` takes optional `database` and `aggregate` options and adds the Phase 3 checks: `tenancy: tenant first and RLS on` (markers read from the migration files, keys, RLS and policies from the migrated database, the committed global list), `tenancy: app role not owner`, `tenancy: forgetful query sees one tenant`, `tenancy: another tenant's row is 404`, `etag: read sends ETag` and `etag: If-Match 428 and 412`. `ConformanceService` gains `routes`, which adds `routes: create and change declare idempotency`, and `build(jwks, db?)`, which receives the `<db>_app` connection of a freshly migrated Postgres 18 database. The caller passes chassis-db's `migrate` and migrations directory, so chassis-testing still depends on no other chassis package. Each check is also exported as a function that returns its failures. `pg` becomes a dependency.
