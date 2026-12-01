---
"@outer-pale/chassis-events": patch
"@outer-pale/chassis-core": patch
---

Parked records can now be redriven and discarded from the command line, never over HTTP. `chassis-redrive [--service <main>] [--wiring <file>] <subscriber> <key>` (the package's `bin/redrive.js`) handles a key's parked records in the order they were parked, each in its own transaction in the record's tenant under the per-key lock, inbox first, and stops at the first record that fails; a consumer taking a new record of the key meanwhile waits for the record in hand and parks behind what is left. `chassis events discard <subscriber> <key> [--reason <text>]` removes the key's first parked record and writes `<service>.audit.discard.v1` in the same transaction. Both load `--wiring` (default `src/redrive-wiring.ts`), a module exporting `wiring`: `{ db, handlers, close? }`, or a function returning it. New exports `redrive`, `discard`, `loadWiring` and their option and result types; `chassis events discard` finds `@outer-pale/chassis-events` in the service itself, so chassis-core gains no dependency.
