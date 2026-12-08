---
"@outer-pale/chassis-core": patch
---

The S-1 breaker now reports its state for each outbound target in the gauge `chassis.outbound.breaker.state` (exported as `BREAKER_STATE_GAUGE`): 0 closed, 1 open, 2 half-open. Once `halfOpenAfterMs` has passed it reads half-open, because the next call would be let through as a probe. The once-per-opening log report is unchanged, and `close()` stops observing the client's targets (06-02, OPS-02).
