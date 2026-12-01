---
"@outer-pale/chassis-testing": patch
---

`conformance()` gains an `events` option that adds five checks: `events: chassis tables match the design`, `events: app role cannot rewrite the outbox`, `events: undeclared type refused at write`, `events: envelope from the caller` and `events: change without event fails commit`. The service passes three probe functions (`create`, `writeUndeclared`, `changeWithoutEvent`), so chassis-testing still imports neither chassis-db nor chassis-events. Services without the option are unaffected (D-32, E7-C-16).
