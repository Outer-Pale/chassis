---
"@outer-pale/chassis-core": patch
---

`chassis declarations export` also writes each declared event, command and audit schema to `schemas/<type>/<rev>.json` (JSON Schema 2020-12, open content model, refused otherwise) and `asyncapi.yaml` (AsyncAPI 3.1). `defineService({ events })` types may carry a `schema`, which declarations.json leaves out (OUT-197).
