---
"@outer-pale/chassis-events": patch
---

`events(...)` adds `trx.audit(action, major, payload)`, which writes an audit record on `audit.<service>` with no aggregate or version and the actor as subject, and `trx.command(target, type, key, payload)`, which writes a command on `cmd.<target>` for a declared target only, after checking the payload against the receiver's schema (highest revision in its contract package, passed as `commandTargets: { [target]: { schemasDir } }`). Every service that uses `events(...)` now declares the chassis audit type `<service>.audit.discard.v1` with its schema (E7-W-7, E7-W-13, E7-S-1).
