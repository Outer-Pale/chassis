---
"@outer-pale/chassis-core": patch
---

Declarations v1 gain the optional `events` block, `defineService({ events })` exports it, and `readPlatformIndex` reads the generated `platform/index.json`. A service that subscribes to its own `cmd.<service>` topic refuses to start without it (OUT-197).
