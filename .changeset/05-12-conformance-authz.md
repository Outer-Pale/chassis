---
"@outer-pale/chassis-testing": patch
---

conformance() grows the authz group (`authz` option): relations declare sensitivity, one refusal audit per minute, a cross-tenant check makes no OpenFGA call, and the declared caller kinds are refused both ways. `authzChecks` and the check functions are exported. (OUT-198)
