---
"@outer-pale/chassis-db": patch
---

`db.tx` gives its transaction `change`, `delete` and `afterCommit`. `defineAggregate({ type, table })` describes a versioned aggregate. `trx.change(agg, id, version, fn, options?)` checks and increments the version in one `UPDATE ... WHERE version = $n RETURNING`: a stale version throws `VersionConflictError` (412 `precondition-failed`, retryable) and a missing row, or another tenant's, throws `NotFoundError` (404 `not-found`); both carry the `chassis.problem` marker. `trx.delete` is a change that reports `version + 1`. A second aggregate in one transaction throws `SecondAggregateError` unless `{ reason }` says why. `trx.afterCommit(fn)` runs after commit and before `db.tx` resolves, never on rollback.
