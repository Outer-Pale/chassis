# @outer-pale/chassis-testing

## 0.13.0

No changes in this release.

## 0.12.2

No changes in this release.

## 0.12.1

No changes in this release.

## 0.12.0

### Minor Changes

- `conformance()` routes take `claims`: every token the checks send to that route carries them, so a `callers: "service"` route (such as `permissions`' grant routes) runs the identity, problem and deadline checks with a service caller's token instead of being refused as a person's (skeleton review M5).

## 0.11.0

### Minor Changes

- `readRelationship` in `@outer-pale/chassis-authz/write` asks OpenFGA whether it stores exactly one tuple (a Read, not a check, so a relation that holds only through the model reads false). `permissions` uses it to count the relationships its version store and OpenFGA disagree on (skeleton review M13, M15). The fake OpenFGA in chassis-testing answers `/read` for a full tuple key.

## 0.10.0

No changes in this release.

## 0.9.0

No changes in this release.

## 0.8.0

No changes in this release.

## 0.7.0

No changes in this release.

## 0.6.0

### Minor Changes

- TN-1 (`checkTenantFirstAndRls`) now fails a view in `public` without `security_invoker`, any materialized view, a permissive policy on a tenant table that lacks the tenant comparison, and a `security definer` function in `public`: each reads a tenant table round its policy (M6). A policy expression must be exactly the tenant comparison (`... or true` beside it fails), partitions are checked like any table, and `security_invoker` is read in every spelling Postgres accepts. A service with one of these fails its conformance suite until it is fixed.

## 0.5.1

No changes in this release.

## 0.5.0

### Minor Changes

- A relationship write that OpenFGA refuses under the model (a computed relation, a subject type, userset or wildcard the relation does not take; a relation or type the model lacks stays 503, since a newer model may add it) now throws 422 `relationship-invalid`, not retryable and final in a message handler, instead of 503 retryable. New `validateRelationship` in `@outer-pale/chassis-authz/write` asks OpenFGA whether the model can hold a tuple without writing it, so `permissions` can refuse before it stores. The fake OpenFGA gains the `invalid` failure kind. Skeleton review M14.

## 0.4.0

### Minor Changes

- 0141edd: Consumer and contract fixes from the December 2026 skeleton review:
  
  - A retry counts its attempt before it runs, so a crash mid-handler still moves toward parking (M8).
  - A restarted subscription stops the old one first, so its retry timers don't run twice (M9).
  - A final refusal on a retry, on redrive or in `outsideTransaction` mode drops the record with its audit instead of parking it (L10).
  - Error text is stripped of NUL bytes before it is stored (L11).
  - `trx.publish` refuses a payload over `MAX_PAYLOAD_BYTES` (600 000 bytes) at write time with `PayloadTooLargeError`, instead of the connector failing later (M11).
  - `compareRevisions` also checks that a reader on the old revision accepts what the new one writes, so a relaxed constraint is breaking (M10).

## 0.3.1

No changes in this release.

## 0.3.0

No changes in this release.

## 0.2.1

No changes in this release.

## 0.2.0

No changes in this release.

## 0.1.13

No changes in this release.

## 0.1.12

### Patch Changes

- 6788613: `conformance({ authz })` adds `authz: own credential cannot write` (C0008), reported as known failing under ruling R-8: the run passes while an OpenFGA preshared key can write, and fails as "unexpectedly passing" once a write is refused, so the marker gets removed. It runs when the new `openFgaCredential` option is given and is skipped with its reason otherwise. New exports: `checkOwnCredentialCannotWrite`, `KNOWN_FAILING_R8`.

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

- 8be434e: Add `startTestOpenFga()` (OpenFGA v1.23.0 by digest, memory datastore, preshared key) and `startFakeOpenFga()` (a `node:http` fake with recorded requests and injected failures) for authorization tests.
- dee8c62: conformance() grows the authz group (`authz` option): relations declare sensitivity, one refusal audit per minute, a cross-tenant check makes no OpenFGA call, and the declared caller kinds are refused both ways. `authzChecks` and the check functions are exported. (OUT-198)

## 0.1.6

### Patch Changes

- 0dc0831: chassis-db: migration 0002_events.sql adds chassis_outbox, chassis_heartbeat, chassis_inbox, chassis_parked and chassis_delivery, the chassis_outbox_pub publication, the `<db>_cdc` grants and the app-role revokes. chassis-testing: `startTestPostgres({ logical })`, a `<db>_cdc` role per service, and the five tables in the tenancy global list.
- f25678b: chassis-testing: `schemaGates({ dir, baseRef })` fails an edited published schema revision (against the merge-base tree in git), a breaking new revision (compared with every earlier revision of the type, by `compareRevisions`), an unknown keyword, a revision gap and a misnamed file.
- ae7fea6: `chassis-events` gains `events(...)` and `defineEvent`: a `db.tx` extension that adds `trx.publish(result, type, payload)`, which writes one outbox row with the topic, version, tenant, actor, correlation, cause and trace set by the chassis, refuses undeclared types and invalid payloads before any insert, takes consecutive versions for several events per change, and fails a transaction that changes without publishing (A-6). `chassis-testing` gains `readOutbox` and `assertOutbox` (E7-W-1, E7-W-5 to E7-W-9, E7-W-12, E7-C-16).
- e8ff51b: `chassis-events` gains `subscribe(...)`: one serial consumer per subscriber on `@platformatic/kafka` with autocommit off. Each record has its delivery count written in its own transaction, then runs in `db.tx` with the record's tenant and a message context, skips a record already in `chassis_inbox`, writes its inbox row and clears its delivery row in the handler's transaction, and only then commits the Kafka offset. A failing record is retried in place and nothing after it is read (the client has no seek or per-partition pause). `chassis-testing` gains `startTestKafka()` (`apache/kafka:4.4.0` as a `GenericContainer`).
- 56a6a07: `conformance()` gains an `events` option that adds five checks: `events: chassis tables match the design`, `events: app role cannot rewrite the outbox`, `events: undeclared type refused at write`, `events: envelope from the caller` and `events: change without event fails commit`. The service passes three probe functions (`create`, `writeUndeclared`, `changeWithoutEvent`), so chassis-testing still imports neither chassis-db nor chassis-events. Services without the option are unaffected (D-32, E7-C-16).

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
