# @outer-pale/chassis-testing

## 0.1.5

No changes in this release.

## 0.1.4

### Patch Changes

- 762fea0: chassis-db gets its first surface: `dbName`, `DbSettings`, `createDb` (a pooled connection as `<db>_app`, named after the service) and `db.tx`, which sets the verified caller's tenant and the request's remaining time as the statement timeout for one transaction only. chassis-testing gets `startTestPostgres`, a postgres:18 Testcontainer with `<db>_owner` and `<db>_app` roles per service.
- 519a0ae: `migrationGates()` runs squawk on the enforced migration rules and checks that released files are unchanged, changes are additive, file names are `NNNN_<name>.sql` and a no-transaction file holds one statement (E06 MG-4).
- e2f7754: `conformance()` takes optional `database` and `aggregate` options and adds the Phase 3 checks: `tenancy: tenant first and RLS on` (markers read from the migration files, keys, RLS and policies from the migrated database, the committed global list), `tenancy: app role not owner`, `tenancy: forgetful query sees one tenant`, `tenancy: another tenant's row is 404`, `etag: read sends ETag` and `etag: If-Match 428 and 412`. `ConformanceService` gains `routes`, which adds `routes: create and change declare idempotency`, and `build(jwks, db?)`, which receives the `<db>_app` connection of a freshly migrated Postgres 18 database. The caller passes chassis-db's `migrate` and migrations directory, so chassis-testing still depends on no other chassis package. Each check is also exported as a function that returns its failures. `pg` becomes a dependency.

## 0.1.3

### Patch Changes

- Add the `none-internal` route kind, allowed only in a service named `edge-auth`, and `mintAccessToken` with RSA test keys for Keycloak-like tokens. `conformance()` skips token checks on `none-internal` routes with a stated reason.

## 0.1.2

### Patch Changes

- OpenAPI 3.1 export (`chassis openapi export`, `exportOpenApi`) with the platform Spectral ruleset shipped as `@outer-pale/chassis-http/contract/spectral.yaml`, the `contract` gates of `release.yml` (export and diff, oasdiff breaking, Spectral), and `conformance(service, { routes })` in chassis-testing with six named identity, Problem and deadline checks.
- a8a6f79: Internal-token verification in `http()` (a required `auth` option, `AuthSettings`, `InternalTokenClaims`, a frozen `request.caller`) and the test token minter and JWKS server in `chassis-testing`.

## 0.1.1

No changes in this release.

## 0.1.0

### Minor Changes

- First release: the eight chassis packages at 0.1.0.
