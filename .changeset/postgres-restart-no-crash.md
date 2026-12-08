---
"@outer-pale/chassis-db": patch
---

A service no longer crashes when Postgres drops a checked-out connection between queries, as it can while Postgres restarts. Every pooled client now has an `error` listener; the error still fails that client's next query, and the pool drops the client on release. A new test stops and starts Postgres under a running service: `/readyz` answers 503 while it is down and 200 again within 15 s, with the same process and pool (S5 "Postgres down", 06-04).
