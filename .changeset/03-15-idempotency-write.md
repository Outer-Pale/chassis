---
"@outer-pale/chassis-http": patch
"@outer-pale/chassis-db": patch
---

Idempotency, write side. The key row is now the first statement of the handler's `db.tx` transaction, inserted under `lock_timeout` 100 ms (the setting is read first and restored after). A twin of a still-running request fails the insert with `55P03` and is answered 409 `idempotency-in-progress`; a twin that committed after this request's short read fails it with `23505`, and is answered with the stored response, or 422 `idempotency-key-reused` when the request differs. A 2xx fills in the response on that row; any other response, a throw or a rollback leaves no row, so the key can be used again. `trx.afterCommit` work runs after the commit and before the response on idempotent routes too. A second `db.tx` on one idempotent request throws `SecondTransactionError`. The idempotency store now has `begin`, `complete` and `release` in place of `insert` (the store was not yet released).
