---
"@outer-pale/chassis-eslint-config": patch
---

The shared config fails lint on `pg`, `pg-pool` and `postgres` imports, `new Pool(...)` and `sql.raw(...)`, so service code can only query through `db.tx` (E06 DB-3).
