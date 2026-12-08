---
"@outer-pale/chassis-testing": minor
---

`conformance({ authz })` adds `authz: own credential cannot write` (C0008), reported as known failing under ruling R-8: the run passes while an OpenFGA preshared key can write, and fails as "unexpectedly passing" once a write is refused, so the marker gets removed. It runs when the new `openFgaCredential` option is given and is skipped with its reason otherwise. New exports: `checkOwnCredentialCannotWrite`, `KNOWN_FAILING_R8`.
