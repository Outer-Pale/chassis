---
"@outer-pale/chassis-events": patch
---

The retry timer and `redrive` now run `outsideTransaction` handlers. A parked outside record is run through the same session lock and `commit()` as a live one, with its parked row as the finish step: on success one inbox row is written and the parked row is deleted in the same transaction; a failure is counted like any other attempt. The live path still waits behind any parked record of its key; only the parked head skips that check. `redrive` stops at the first outside record that fails, as for transaction handlers. The internal `OUTSIDE_NOT_RETRIABLE` guard is gone. `discard` is unchanged.
