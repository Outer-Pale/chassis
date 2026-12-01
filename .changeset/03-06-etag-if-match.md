---
"@outer-pale/chassis-http": patch
---

`setEtag(reply, version)` and `ifMatch(request)`: a read sends a strong `ETag`, and a change without `If-Match` is 428 `precondition-required`, a weak, list, `*` or non-numeric one 412 `precondition-failed`. The error handler answers errors carrying the structural `Symbol.for("chassis.problem")` marker (4xx only) as Problems, and `installDeadline` sets the absolute deadline on `request[Symbol.for("chassis.deadline")]` for `db.tx`. `CHASSIS_PROBLEM` and `CHASSIS_DEADLINE` are exported.
