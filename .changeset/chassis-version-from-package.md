---
"@outer-pale/chassis-core": patch
---

`chassisVersion` is read from chassis-core's own package.json instead of a constant that still said 0.1.0, so the declarations a service exports record the chassis version it really runs.
