---
"@outer-pale/chassis-http": patch
---

Routes now enforce their declared `callers` (a person's token on a `service` route, or a service token on a `person` route, gets 403 `forbidden`). A service caller is a token whose `sub` equals `client_id` and is `svc:<name>`. `acceptsOnBehalfOf` is refused at start-up outside the `permissions` service. On a route that declares it, a service caller's top-level `onBehalfOf` (a person UUID) is removed from the body and set on the request under `Symbol.for("chassis.onBehalfOf")` as `{ id, via }`; `request.caller` is never rewritten. `onBehalfOf` anywhere else gets 400. New exports: `isServiceCaller`, `ON_BEHALF_OF` (OUT-198).
