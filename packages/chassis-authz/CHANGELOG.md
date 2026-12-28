# @outer-pale/chassis-authz

## 0.13.0

### Minor Changes

- `authz()` takes two new optional settings, for a service that sets a relation the platform's base module defines (Setpiece's `docs/designs/org-admin.md`):
  
  - `types` names the OpenFGA type of an aggregate that is not `<service>_<aggregate>`: `types: { organisation: "tenant" }` makes `trx.grant`, `authz.revoke` and `authz.requireStored` on it use `tenant:<row id>`. `objectType` takes the same map as an optional third argument.
  - `baseSource` is the text of the platform's `fga/base.fga`: a declared relation may come from it, such as `tenant#admin`. A relation in neither module still stops start-up.
  
  The service template's copy of `base.fga` gains `tenant#admin`, so it must be used with a platform whose `fga/base.fga` has it.

### Patch Changes

- @outer-pale/chassis-core@0.13.0
  - @outer-pale/chassis-db@0.13.0
  - @outer-pale/chassis-events@0.13.0
  - @outer-pale/chassis-http@0.13.0

## 0.12.2

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.12.2
  - @outer-pale/chassis-db@0.12.2
  - @outer-pale/chassis-events@0.12.2
  - @outer-pale/chassis-http@0.12.2

## 0.12.1

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.12.1
  - @outer-pale/chassis-db@0.12.1
  - @outer-pale/chassis-events@0.12.1
  - @outer-pale/chassis-http@0.12.1

## 0.12.0

### Patch Changes

- @outer-pale/chassis-db@0.12.0
  - @outer-pale/chassis-events@0.12.0
  - @outer-pale/chassis-http@0.12.0
  - @outer-pale/chassis-core@0.12.0

## 0.11.0

### Minor Changes

- `readRelationship` in `@outer-pale/chassis-authz/write` asks OpenFGA whether it stores exactly one tuple (a Read, not a check, so a relation that holds only through the model reads false). `permissions` uses it to count the relationships its version store and OpenFGA disagree on (skeleton review M13, M15). The fake OpenFGA in chassis-testing answers `/read` for a full tuple key.

### Patch Changes

- @outer-pale/chassis-db@0.11.0
  - @outer-pale/chassis-events@0.11.0
  - @outer-pale/chassis-http@0.11.0
  - @outer-pale/chassis-core@0.11.0

## 0.10.0

### Patch Changes

- @outer-pale/chassis-core@0.10.0
  - @outer-pale/chassis-db@0.10.0
  - @outer-pale/chassis-events@0.10.0
  - @outer-pale/chassis-http@0.10.0

## 0.9.0

### Minor Changes

- A request that fails because the database cannot be reached (a refused or dropped connection, Postgres shutting down or starting, too many connections, no pooled connection in time) answers 503 `unavailable` with `retryable: true` and one warning line, instead of a 500 with an exception report until `/readyz` fails (OP-394, review 06-10, L26). The `POST /v1/grants` body schema is closed (`additionalProperties: false`), as the revoke body already was, and both say which fields `permissions` does not read (review 04-17, L20).

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-http@0.9.0
  - @outer-pale/chassis-core@0.9.0
  - @outer-pale/chassis-db@0.9.0
  - @outer-pale/chassis-events@0.9.0

## 0.8.0

### Minor Changes

- ADR 0018's missing chassis metrics (OP-393, review findings 06-11 and 08-11): `http.client.request.duration` for every outbound call, `chassis.authz.check.duration` for checks, batch checks and lists at OpenFGA, `db.client.connection.count` and `db.client.connection.pending_requests` for each pool, and `nodejs.eventloop.delay.p99`, started by `@outer-pale/chassis-core/register`. `docs/metrics.md` lists them.

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.8.0
  - @outer-pale/chassis-db@0.8.0
  - @outer-pale/chassis-events@0.8.0
  - @outer-pale/chassis-http@0.8.0

## 0.7.0

### Minor Changes

- Logs and traces carry the request's context (OP-392, review findings 08-08 and 08-09). Once the internal token verifies, every later request log line and the request's span carry `tenant` and `correlation_id` (the incoming `x-chassis-correlation-id`, or the request's own id). An exception report carries the request's tenant and correlation id. The outbound client starts one client span per call and sends its `traceparent`, so the target joins the caller's trace. The direct grant and revoke calls to `permissions` send the operation's correlation id, so `relationship.granted` names the same operation as the request. A correlation id the receiver would refuse (from a record made outside the chassis) is left off the direct grant.

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.7.0
  - @outer-pale/chassis-http@0.7.0
  - @outer-pale/chassis-db@0.7.0
  - @outer-pale/chassis-events@0.7.0

## 0.6.0

### Patch Changes

- @outer-pale/chassis-db@0.6.0
  - @outer-pale/chassis-events@0.6.0
  - @outer-pale/chassis-http@0.6.0
  - @outer-pale/chassis-core@0.6.0

## 0.5.1

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-db@0.5.1
  - @outer-pale/chassis-events@0.5.1
  - @outer-pale/chassis-http@0.5.1
  - @outer-pale/chassis-core@0.5.1

## 0.5.0

### Minor Changes

- A relationship write that OpenFGA refuses under the model (a computed relation, a subject type, userset or wildcard the relation does not take; a relation or type the model lacks stays 503, since a newer model may add it) now throws 422 `relationship-invalid`, not retryable and final in a message handler, instead of 503 retryable. New `validateRelationship` in `@outer-pale/chassis-authz/write` asks OpenFGA whether the model can hold a tuple without writing it, so `permissions` can refuse before it stores. The fake OpenFGA gains the `invalid` failure kind. Skeleton review M14.

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.5.0
  - @outer-pale/chassis-db@0.5.0
  - @outer-pale/chassis-events@0.5.0
  - @outer-pale/chassis-http@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [3409b02]
- Updated dependencies [0141edd]
  - @outer-pale/chassis-http@0.4.0
  - @outer-pale/chassis-events@0.4.0
  - @outer-pale/chassis-db@0.4.0
  - @outer-pale/chassis-core@0.4.0

## 0.3.1

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.3.1
  - @outer-pale/chassis-db@0.3.1
  - @outer-pale/chassis-events@0.3.1
  - @outer-pale/chassis-http@0.3.1

## 0.3.0

### Minor Changes

- `authz.requireStored(request, relation, { aggregate, id })`: a permission check run before `db.tx`. It reads the row for the caller's tenant with the revoke's short read, which gives its pool connection back before OpenFGA is asked, answers 404 with no check and no audit when there is no row, then runs `require`. Routes use it so no check holds a pool connection (chassis ADR 0008 R1; skeleton review H2, M17).

### Patch Changes

- @outer-pale/chassis-core@0.3.0
  - @outer-pale/chassis-db@0.3.0
  - @outer-pale/chassis-events@0.3.0
  - @outer-pale/chassis-http@0.3.0

## 0.2.1

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-core@0.2.1
  - @outer-pale/chassis-db@0.2.1
  - @outer-pale/chassis-events@0.2.1
  - @outer-pale/chassis-http@0.2.1

## 0.2.0

### Patch Changes

- Updated dependencies [ebc67d6]
  - @outer-pale/chassis-core@0.2.0
  - @outer-pale/chassis-db@0.2.0
  - @outer-pale/chassis-events@0.2.0
  - @outer-pale/chassis-http@0.2.0

## 0.1.13

### Patch Changes

- Updated dependencies [24b9c15]
  - @outer-pale/chassis-core@0.1.13
  - @outer-pale/chassis-db@0.1.13
  - @outer-pale/chassis-events@0.1.13
  - @outer-pale/chassis-http@0.1.13

## 0.1.12

### Patch Changes

- Updated dependencies [909c818]
- Updated dependencies [c74c51a]
- Updated dependencies [c24f490]
- Updated dependencies [04f6f69]
  - @outer-pale/chassis-core@0.1.12
  - @outer-pale/chassis-events@0.1.12
  - @outer-pale/chassis-db@0.1.12
  - @outer-pale/chassis-http@0.1.12

## 0.1.11

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-events@0.1.11
  - @outer-pale/chassis-core@0.1.11
  - @outer-pale/chassis-db@0.1.11
  - @outer-pale/chassis-http@0.1.11

## 0.1.10

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-http@0.1.10
  - @outer-pale/chassis-core@0.1.10
  - @outer-pale/chassis-db@0.1.10
  - @outer-pale/chassis-events@0.1.10

## 0.1.9

### Patch Changes

- Updated dependencies
  - @outer-pale/chassis-http@0.1.9
  - @outer-pale/chassis-core@0.1.9
  - @outer-pale/chassis-db@0.1.9
  - @outer-pale/chassis-events@0.1.9

## 0.1.8

### Patch Changes

- a5e5a1a: Send the service token to `permissions` in `x-chassis-internal-token` (chassis-http's `INTERNAL_TOKEN_HEADER`), not `authorization: Bearer`, on the direct grant (`POST /v1/grants`) and on `authz.revoke` (`POST /v1/revokes`). chassis-http reads only that header, so 0.1.7's calls were all refused with 401 (OUT-328).
- @outer-pale/chassis-core@0.1.8
  - @outer-pale/chassis-db@0.1.8
  - @outer-pale/chassis-events@0.1.8
  - @outer-pale/chassis-http@0.1.8

## 0.1.7

### Patch Changes

- ca283e2: chassis-authz: `authz({ service, outbound, settings, key, relations, model })` returns `can`, `allowed`, `which`, `markWrite` and the `declaration` for `defineService({ authz })`. Checks go to OpenFGA's HTTP API through the outbound client's `openfga` target (no `@openfga/sdk`), so the breaker and bulkhead apply, with a Bearer preshared key and every answer checked against a schema. No function takes a subject: it is the token's `sub`, or `ce_authid` for an `app_user` message actor (a `service_account` actor is denied with no call). An object of another tenant is denied with no call. Sensitive relations and checks after a write read at `HIGHER_CONSISTENCY`; answers are remembered for one request only. A check that cannot be made (breaker open, network error, any status but 200, a body that does not fit) is a 503 Problem `authz-unavailable` with `retryable: true`; a spent budget is 504. `allowed` makes one `batch-check` per 50 objects, `which` one `list-objects`. Start-up fails, listing each, when the model module defines a relation that is not declared with its sensitivity or a declared one is missing from it. New `AuthzSettings` (`authz.url`, `authz.storeId`, `authz.modelId`) and `OPENFGA_KEY_SECRET`.
- edf833d: chassis-authz: `authz.require(ctx, relation, object)` answers a refused check with a 403 `forbidden` Problem. The first refusal of an (actor, action, object) in a minute writes one `<svc>.audit.refusal.v1` record (payload `action`, `object`, `reason`) through `trx.audit`, in its own short `db.tx` with a fresh context, before the 403 is thrown: it is not rolled back with the handler's transaction and an idempotent request does not refuse it as a second transaction. Later refusals in the window add 1 to the `chassis.authz.refusals` counter (attributes `action`, `service`). In a message handler the 403 also carries `Symbol.for("chassis.finalRefusal")`, so the live consumer loop records the message as handled, not parked and not reported. `authz()` now returns `eventsOptions` (spread into `events({...})`, declaring the refusal audit type) and `useDb(db)` (the database `require` audits through). New exports `REFUSAL_ACTION`, `RefusalAuditSchema`, `refusalAuditType`, `REFUSAL_WINDOW_MS`, `REFUSALS_COUNTER`. chassis-events exports `messageContext(envelope)`, so a handler can pass its record's context to `require`.
- e9103a8: chassis-authz: `trx.grant(result, { relation, user? })` on the aggregate the transaction created or changed. It always writes a `permissions.grant.v1` command on `cmd.permissions` through `trx.command`, in the transaction, with the object (`<svc>_<aggregate>:<id>`), relation, user (default `user:<actor id>`), the aggregate's version when the call runs (1 on create) and the actor. After commit it calls `POST /v1/grants` on permissions with a service-context token and the same body (plus `onBehalfOf` for a person actor), waits at most 2 s capped by the request's budget minus 50 ms, and never fails the request: a failure is logged once with code `chassis.authz.grant_direct_failed`. A result not made in this transaction is refused with `NotAResultOfThisTransactionError`; checks after a grant in the same request use `HIGHER_CONSISTENCY`. `authz()` takes `tokens` (chassis-core `serviceTokens`) and an optional `logger`, returns `extension` (pass to `createDb({ extensions })` with the events extension), and its `eventsOptions` now include `commandTargets.permissions`. The package ships its wire schemas in `schemas/` (`permissions.grant.v1/1.json`, `bodies/grants.v1.json`), exported as `PERMISSIONS_SCHEMAS_DIR`. New exports `GRANT_COMMAND`, `GRANT_DIRECT_FAILED`, `GRANT_WAIT_MS`, `objectType` and the types `GrantBody`, `GrantLogger`, `GrantOptions`, `GrantTrxExtras`.
- 8f8dcfa: chassis-authz: `authz.revoke(request, { aggregate, id }, { relation, user })`, called in a route before `db.tx` (D-14). Before any network call and storing nothing, it requires the request's `Idempotency-Key` (400 `idempotency-key-required`), requires `If-Match` (428 `precondition-required`), reads the row's stored version n with its own short read-only transaction for the caller's tenant (404 `not-found` for no row, another tenant's included) and compares it with `If-Match` (412 `precondition-failed`). It then sends `POST /v1/revokes` to permissions with a service-context token, version n + 1 (never taken from `If-Match`) and key `sha256(canonical JSON of { key, object, relation, subject })` as hex, so a retried request sends an identical revoke. A failed revoke throws 503 `authz-unavailable` (`retryable: true`), a refused one throws permissions' status and code, so the route's transaction never opens. `authz().extension` now fails a transaction at commit with `RevokeUntouchedError` when it does not change or delete an aggregate the request revoked on (the revoke stands). The body schema ships as `schemas/bodies/revokes.v1.json` (closed). New entry point `@outer-pale/chassis-authz/write` with `writeRelationship({ outbound, settings, key }, { op: "grant" | "revoke", tuple, remainingMs? })`, which applies a grant with `on_duplicate: "ignore"` or a revoke with `on_missing: "ignore"` and throws on failure; the shared lint config allows it only in `permissions` (D-19). New exports `PENDING_REVOKES`, `REVOKE_WAIT_MS`, `RevokeUntouchedError`, `revokeKey` and the types `Revoke`, `RevokeBody`, `RevokeOptions`, `RevokeTarget`.
- Updated dependencies [112d362]
- Updated dependencies [a3f584a]
- Updated dependencies [b0d12a4]
- Updated dependencies [11fb0cf]
- Updated dependencies [42eeb80]
- Updated dependencies [08c53cf]
- Updated dependencies [b32502d]
- Updated dependencies [edf833d]
  - @outer-pale/chassis-events@0.1.7
  - @outer-pale/chassis-core@0.1.7
  - @outer-pale/chassis-http@0.1.7
  - @outer-pale/chassis-db@0.1.7

## 0.1.6

No changes in this release.

## 0.1.5

No changes in this release.

## 0.1.4

No changes in this release.

## 0.1.3

No changes in this release.

## 0.1.2

No changes in this release.

## 0.1.1

No changes in this release.

## 0.1.0

### Minor Changes

- First release: the eight chassis packages at 0.1.0.
