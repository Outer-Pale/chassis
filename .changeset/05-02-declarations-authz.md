---
"@outer-pale/chassis-core": patch
---

Declarations v1 accept `calls` as service names (the `maxItems: 0` pin is gone), gain the optional `authz` block (model module and relations with a `sensitive` flag) and the optional route field `acceptsOnBehalfOf`. `defineService({ authz })` exports `calls` and the block, and refuses an authz registration whose events declaration has no `permissions` command target (OUT-198).
