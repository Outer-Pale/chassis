# @outer-pale/chassis-eslint-config

## 0.13.0

No changes in this release.

## 0.12.2

No changes in this release.

## 0.12.1

No changes in this release.

## 0.12.0

No changes in this release.

## 0.11.0

No changes in this release.

## 0.10.0

### Minor Changes

- The shared lint config refuses the indirect forms the static rules missed: `import()` and `require()` of `pg`, Kafka clients, `@openfga/sdk` and (outside `permissions`) the authz write entry; `db.pool`; setting `chassis.tenant_id` by hand; destructured `roles`/`groups`/`scopes`; and `includes()` of an admin role name. A new rule, `chassis/no-import-outside-package`, refuses a relative import, export-from, `import()` or `require()` that leaves the linted file's own package (ADR 0002). Lint still stops accidents, not intent: a computed key or a plain HTTP call with the shared OpenFGA key gets past it (ruling R-8's interim).

## 0.9.0

No changes in this release.

## 0.8.0

No changes in this release.

## 0.7.0

No changes in this release.

## 0.6.0

No changes in this release.

## 0.5.1

No changes in this release.

## 0.5.0

No changes in this release.

## 0.4.0

No changes in this release.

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

No changes in this release.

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

- ed6559a: chassis-eslint-config: three authorization lint rules. `@openfga/sdk` is refused everywhere; `@outer-pale/chassis-authz/write` is refused unless the linted package is named `permissions`; role, scope and group checks (`.roles`, `.groups`, `.scopes`, `realm_access`, `resource_access`, `.includes("admin")`) are refused in every service. The config is now also available as the `chassisConfig({ service })` factory; the default export reads the service name from `package.json`.

## 0.1.6

### Patch Changes

- 812227f: `chassis-events` depends on `@platformatic/kafka` 2.19.0 (exact) and has a test script; the shared lint config fails on `@platformatic/kafka`, `kafkajs` and `node-rdkafka` imports, so only `chassis-events` talks to Kafka (E7-C-12).

## 0.1.5

No changes in this release.

## 0.1.4

### Patch Changes

- 8ac4d2a: The shared config fails lint on `pg`, `pg-pool` and `postgres` imports, `new Pool(...)` and `sql.raw(...)`, so service code can only query through `db.tx` (E06 DB-3).

## 0.1.3

No changes in this release.

## 0.1.2

No changes in this release.

## 0.1.1

No changes in this release.

## 0.1.0

### Minor Changes

- First release: the eight chassis packages at 0.1.0.
