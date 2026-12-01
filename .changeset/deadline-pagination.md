---
"@outer-pale/chassis-http": patch
---

Request deadline: `x-chassis-budget-ms` (0 included) and the route's `timeoutMs` become an abort signal (`requestSignal`), and a spent budget answers 504 `deadline-exceeded` without calling the handler. Signed `pageToken` helpers (`encodePageToken`, `decodePageToken`); a tampered token answers 400.
