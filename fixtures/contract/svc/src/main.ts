import Type from "typebox";
import { defineService } from "@outer-pale/chassis-core";
import { routeMeta } from "@outer-pale/chassis-http";
import { routes } from "./routes.ts";

const here = new URL("..", import.meta.url).pathname;

// One committed revision per event type: the schema gates of release.yml and contract-fixture.yml are proved on it.
const created = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: { id: { type: "string" }, name: { type: "string" } },
  required: ["id", "name"],
};

export const service = defineService({
  name: "contract-fixture",
  config: { schema: Type.Object({}), file: `${here}config.yaml` },
  http: { routes: routeMeta(routes) },
  events: {
    schemaBase: "https://schemas.example.test/contract-fixture",
    aggregates: ["example"],
    types: [{ type: "contract-fixture.example.created.v1", aggregate: "example", kind: "state", major: 1, rev: 1, schema: created }],
    commands: [],
    audits: [],
    subscriptions: [],
    commandTargets: [],
    acceptsCommandsFrom: [],
  },
});

await service.start();
