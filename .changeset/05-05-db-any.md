---
"@outer-pale/chassis-events": patch
---

`startEvents`, `subscribe`, `redrive`, `discard` and `RedriveWiring` now take `db: Db<any>`, so a service passes its typed `Db<DB>` with no cast and the template's `forEvents` helper is no longer needed. `Db`'s own default type argument is unchanged, and callers that still pass the untyped `Db` compile as before.
