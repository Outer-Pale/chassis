// Run through `chassis declarations export --service test/fixtures/events-service/main.ts`.
// Env FIXTURE_SCHEMA_DRAFT / FIXTURE_CLOSED pick a bad schema for the refusal cases.
import Type from "typebox";
import { defineService } from "@outer-pale/chassis-core";

const here = new URL("../svc/", import.meta.url).pathname;

const schema = {
  $schema: process.env["FIXTURE_SCHEMA_DRAFT"] ?? "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: { id: { type: "string" }, name: { type: "string" } },
  required: ["id", "name"],
  ...(process.env["FIXTURE_CLOSED"] === "1" ? { additionalProperties: false } : {}),
};

export const service = defineService({
  name: "sample",
  config: {
    schema: Type.Object({ greeting: Type.String(), region: Type.String(), limit: Type.Integer({ minimum: 1 }) }),
    file: `${here}config.yaml`,
  },
  http: { routes: [] },
  events: {
    schemaBase: "https://schemas.example.test/sample",
    aggregates: ["example"],
    types: [{ type: "sample.example.created.v1", aggregate: "example", kind: "state", major: 1, rev: 1, schema }],
    commands: [
      {
        type: "sample.sink.ping.v1",
        major: 1,
        rev: 1,
        schema: { ...schema, properties: { id: { type: "string" } }, required: ["id"] },
      },
    ],
    audits: [{ type: "sample.audit.refused.v1", major: 1, rev: 1, schema: { ...schema, required: ["id"] } }],
    subscriptions: [
      { subscriber: "sample.main", topic: "sample.example", mode: "inTransaction", types: ["sample.example.created.v1"] },
      { subscriber: "sample.cmd", topic: "cmd.sample", mode: "inTransaction", types: [] },
      { subscriber: "sample.peer", topic: "peer.thing", mode: "inTransaction", types: [] },
    ],
    commandTargets: [],
    acceptsCommandsFrom: ["sample"],
  },
});

await service.start();
