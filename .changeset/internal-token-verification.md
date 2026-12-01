---
"@outer-pale/chassis-http": patch
"@outer-pale/chassis-testing": patch
---

Internal-token verification in `http()` (a required `auth` option, `AuthSettings`, `InternalTokenClaims`, a frozen `request.caller`) and the test token minter and JWKS server in `chassis-testing`.
