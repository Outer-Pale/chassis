---
"@outer-pale/chassis-http": patch
---

Internal-token verification allows 5 s of clock difference instead of 30 s, so an expired 60 s token is refused within 5 s of its expiry (Harry, 12 Dec 2026, skeleton review).
