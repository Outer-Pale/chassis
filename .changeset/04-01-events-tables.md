---
"@outer-pale/chassis-db": patch
"@outer-pale/chassis-testing": patch
---

chassis-db: migration 0002_events.sql adds chassis_outbox, chassis_heartbeat, chassis_inbox, chassis_parked and chassis_delivery, the chassis_outbox_pub publication, the `<db>_cdc` grants and the app-role revokes. chassis-testing: `startTestPostgres({ logical })`, a `<db>_cdc` role per service, and the five tables in the tenancy global list.
