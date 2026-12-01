---
"@outer-pale/chassis-db": patch
---

chassis-db: `createDb({ extensions })` lets an extension add methods to every `db.tx` transaction and veto its commit; `trx.create` inserts at version 1; each create, change and delete is recorded in a per-transaction results list; `advanceVersion` gives a second event for one change the next version; `db.session` lends one pooled connection; `migrateData` is the per-tenant data-migration helper.
