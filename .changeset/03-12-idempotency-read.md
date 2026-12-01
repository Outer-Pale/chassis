---
"@outer-pale/chassis-http": patch
"@outer-pale/chassis-db": patch
---

Idempotency, read side. `http({ ..., db })` takes an idempotency store (chassis-db's `createIdempotencyStore(db)`); with it, a change route declared `idempotent: 'required'` or `'optional'` checks `Idempotency-Key` (`^[A-Za-z0-9_-]{16,128}$`, else 400). A missing key on a `required` route is 400 `idempotency-key-required`. A stored response for the same tenant, `sub`, `client_id`, route template and key replays with its status, body, `ETag`, `Location` and `Content-Type` and the handler does not run; the same key with a different method, route, params, query or body (canonical SHA-256) is 422 `idempotency-key-reused`. A 2xx response is stored in the handler's own `db.tx` transaction through `Symbol.for("chassis.tx.hooks")` on the request: the value the `db.tx` callback returns is the stored body (jsonb, so a replay is equal JSON). `@outer-pale/chassis-db` is an optional peer dependency of chassis-http and is never imported at run time.
