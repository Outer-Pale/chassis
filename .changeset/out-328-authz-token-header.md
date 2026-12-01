---
"@outer-pale/chassis-authz": patch
---

Send the service token to `permissions` in `x-chassis-internal-token` (chassis-http's `INTERNAL_TOKEN_HEADER`), not `authorization: Bearer`, on the direct grant (`POST /v1/grants`) and on `authz.revoke` (`POST /v1/revokes`). chassis-http reads only that header, so 0.1.7's calls were all refused with 401 (OUT-328).
