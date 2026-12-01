# @outer-pale/chassis-events

## 0.1.6

### Patch Changes

- 812227f: `chassis-events` depends on `@platformatic/kafka` 2.19.0 (exact) and has a test script; the shared lint config fails on `@platformatic/kafka`, `kafkajs` and `node-rdkafka` imports, so only `chassis-events` talks to Kafka (E7-C-12).
- 3e217a4: `chassis-events` exports the event envelope (a TypeBox schema checked against the official CloudEvents schema), the `ce_type`, `ce_dataschema` and topic formatters that set every identity the outbox carries, and `buildHeaders`, `toKafkaHeaders` and `readHeaders` for the `ce_*` Kafka headers (E7-W-5, E7-W-10, E7-W-11, E7-W-14).
- ae7fea6: `chassis-events` gains `events(...)` and `defineEvent`: a `db.tx` extension that adds `trx.publish(result, type, payload)`, which writes one outbox row with the topic, version, tenant, actor, correlation, cause and trace set by the chassis, refuses undeclared types and invalid payloads before any insert, takes consecutive versions for several events per change, and fails a transaction that changes without publishing (A-6). `chassis-testing` gains `readOutbox` and `assertOutbox` (E7-W-1, E7-W-5 to E7-W-9, E7-W-12, E7-C-16).
- e8ff51b: `chassis-events` gains `subscribe(...)`: one serial consumer per subscriber on `@platformatic/kafka` with autocommit off. Each record has its delivery count written in its own transaction, then runs in `db.tx` with the record's tenant and a message context, skips a record already in `chassis_inbox`, writes its inbox row and clears its delivery row in the handler's transaction, and only then commits the Kafka offset. A failing record is retried in place and nothing after it is read (the client has no seek or per-partition pause). `chassis-testing` gains `startTestKafka()` (`apache/kafka:4.4.0` as a `GenericContainer`).
- 5a9a7be: `subscribe(...)` now runs the receive-side checks of design checkpoint 4.2 before any handler, inbox or parking step. Step 1a drops a record whose `ce_source` is not the topic's service, whose `ce_type` does not belong to the topic's service and aggregate, or (on `cmd.<me>`) whose sender is not declared in `platform/index.json` or whose type names another target. Step 1b skips an event or audit type the subscriber does not handle. Step 1c checks the payload against the highest installed revision of the type's major: unknown extra fields pass, a missing or mistyped required field is held. Each drop and skip writes one log line with a stable `chassis.events.*` code (`EVENT_CODES`, documented in `etc/event-codes.md`) and ids only, never the payload. `handlers` is now a list of `{ topic, type, handle, schemas }`, chosen by (topic, type); `platformIndex` is required for `cmd.` topics.
- 8e7e649: `subscribe(...)` now parks instead of holding. A record whose handler fails is parked in a fresh transaction (`chassis_parked`, no inbox row, delivery row deleted); later records of the same key are appended behind it under a per-key advisory lock without running the handler, while other keys keep flowing. A record on its third delivery with no outcome is parked without running the handler (inbox checked first). An unknown command type and a payload that fails its schema are parked at once. One exception report is written at a record's first park (new optional `reportLogger` on `SubscribeOptions`, context kind `message`). When parking itself fails the consumer holds the record and retries with backoff: no offset is committed past an unresolved record. New codes `chassis.events.parked`, `unknown_command_parked`, `schema_invalid_parked` and `parking_failed`, documented in `etc/event-codes.md`.
- e35e90e: Parked records can now be redriven and discarded from the command line, never over HTTP. `chassis-redrive [--service <main>] [--wiring <file>] <subscriber> <key>` (the package's `bin/redrive.js`) handles a key's parked records in the order they were parked, each in its own transaction in the record's tenant under the per-key lock, inbox first, and stops at the first record that fails; a consumer taking a new record of the key meanwhile waits for the record in hand and parks behind what is left. `chassis events discard <subscriber> <key> [--reason <text>]` removes the key's first parked record and writes `<service>.audit.discard.v1` in the same transaction. Both load `--wiring` (default `src/redrive-wiring.ts`), a module exporting `wiring`: `{ db, handlers, close? }`, or a function returning it. New exports `redrive`, `discard`, `loadWiring` and their option and result types; `chassis events discard` finds `@outer-pale/chassis-events` in the service itself, so chassis-core gains no dependency.
- 6408411: chassis-core: `addReadinessCheck(name, check, { informational: true })`; `readinessChecks()` entries carry `informational`. chassis-http: `/readyz` lists a failing informational check under `informational` and never answers 503 for it. chassis-events: `startEvents` connects as `svc-<service>` with the password read from `/run/secrets/chassis/kafka-password`, starts each subscription (retrying while Kafka is down), reports Kafka as an informational readiness check, and stops the consumers on drain; the consumer's span for each record continues the producer's trace from `ce_traceparent`.
- 7e75296: `events(...)` adds `trx.audit(action, major, payload)`, which writes an audit record on `audit.<service>` with no aggregate or version and the actor as subject, and `trx.command(target, type, key, payload)`, which writes a command on `cmd.<target>` for a declared target only, after checking the payload against the receiver's schema (highest revision in its contract package, passed as `commandTargets: { [target]: { schemasDir } }`). Every service that uses `events(...)` now declares the chassis audit type `<service>.audit.discard.v1` with its schema (E7-W-7, E7-W-13, E7-S-1).
- da223ff: `subscribe` gains `outsideTransaction` mode for a handler registered with `mode: "outsideTransaction"`. The chassis does the delivery count, sender, schema, parked-key and inbox checks first, then takes the key's lock as a session lock on a dedicated connection from `db.session` (no transaction is held across the handler's external calls) and calls `handle({ message, commit, connection })`. `commit(connection?, { audit? })` writes the inbox row and deletes the delivery row in one transaction on the connection given (or the lock connection); with `audit: { action, major?, payload }` the audit outbox row is written in that same transaction through the service's `trx.audit` (a Db made with `events(...)`). A handler that returns without calling `commit` has failed and is parked, like one that throws. The retry timer and `redrive` do not run these handlers yet: they fail the attempt with a stated reason. New exported types `OutsideHandlerRegistration`, `OutsideHandler`, `OutsideInput`, `OutsideCommit` and `CommitAudit`.
- c04f4c4: Parked keys are now retried by a timer: after 1 s, 5 s, 30 s and 2 min, each with 20% jitter, five attempts in all counted in `chassis_parked.attempts`. Each attempt is one transaction in the record's tenant under the per-key lock, checks the inbox first, and works through the key's parked records in the order they were parked. Retries make no exception report; when the attempts run out the key stays parked and one more report is made, with the new code `chassis.events.parked_exhausted`. A key parked as an unknown command type is retried at subscriber start-up (P-11). New observable gauge `chassis.events.parked` (attribute `subscriber`) reports parked keys. New optional `retries` on `SubscribeOptions` (`RetryOptions`: `clock`, `random`), and exported `RETRY_SCHEDULE_MS`, `MAX_ATTEMPTS`, `RETRY_JITTER`, `RetryClock`.
- Updated dependencies [0dc0831]
- Updated dependencies [9b20eff]
- Updated dependencies [6184f54]
- Updated dependencies [acb6fbf]
- Updated dependencies [e35e90e]
- Updated dependencies [6408411]
  - @outer-pale/chassis-db@0.1.6
  - @outer-pale/chassis-core@0.1.6

## 0.1.5

No changes in this release.

## 0.1.4

No changes in this release.

## 0.1.3

No changes in this release.

## 0.1.2

No changes in this release.

## 0.1.1

No changes in this release.

## 0.1.0

### Minor Changes

- First release: the eight chassis packages at 0.1.0.
