---
"@outer-pale/chassis-events": patch
---

The envelope actor of a service's call made for a person, and final refusals in message handlers. A request context carrying `Symbol.for("chassis.onBehalfOf")` = `{ id, via }` (set by chassis-http) gives `ce_authtype` `app_user`, `ce_authid` the person and `ce_authclaims` exactly `{"via":"<via>"}`; a command record received on `cmd.<me>` keeps the person but its claims become exactly `{"via":"<ce_source>"}`, so the direct and outbox paths of a grant carry the same actor (D-23). A handler error carrying `Symbol.for("chassis.finalRefusal")` (exported as `FINAL_REFUSAL`, with `isFinalRefusal`) is final: its transaction rolls back, the inbox row commits, nothing is parked or reported, and one `chassis.events.final_refusal` line is logged. Any other error still parks. Exports `ON_BEHALF_OF`.
