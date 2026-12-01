---
"@outer-pale/chassis-db": patch
---

`TxContext` no longer declares a symbol index signature, so a Fastify request (or any object with a `caller`) can be passed to `db.tx` without a cast. The deadline and transaction-hook symbols are still read from the context at run time.
