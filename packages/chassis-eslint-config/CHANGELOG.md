# @outer-pale/chassis-eslint-config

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
