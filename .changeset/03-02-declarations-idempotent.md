---
"@outer-pale/chassis-core": patch
"@outer-pale/chassis-http": patch
---

Declarations v1 gain an optional `database: { poolMax }` field, and `defineService` takes a matching `database` option. A route's `idempotent` becomes `'required' | 'optional' | 'none'`: POST, PUT, PATCH and DELETE routes without it are refused at start-up, and `'none'` is allowed only on none-internal routes or in `permissions`. The declarations still record `idempotent` as a boolean.
