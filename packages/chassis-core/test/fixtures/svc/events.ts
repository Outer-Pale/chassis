// Run with `node test/fixtures/svc/events.ts`. Env EVENTS_TOPIC picks the subscription topic.
import Type from "typebox";
import { defineService } from "@outer-pale/chassis-core";

const here = new URL(".", import.meta.url).pathname;

const service = defineService({
  name: "sample",
  config: {
    schema: Type.Object({ greeting: Type.String(), region: Type.String(), limit: Type.Integer({ minimum: 1 }) }),
    file: `${here}config.yaml`,
  },
  http: { routes: [] },
  events: {
    schemaBase: "https://schemas.example.test/sample",
    aggregates: ["example"],
    types: [],
    commands: [],
    audits: [],
    subscriptions: [
      { subscriber: "sample.main", topic: process.env["EVENTS_TOPIC"] ?? "sample.example", mode: "inTransaction", types: [] },
    ],
    commandTargets: [],
    acceptsCommandsFrom: [],
  },
});

try {
  const started = await service.start();
  console.log(JSON.stringify({ started: true, index: started.platformIndex() ?? null }));
  process.exit(0);
} catch (e) {
  console.log(JSON.stringify({ started: false, error: (e as Error).message }));
  process.exit(3);
}
