import Type from "typebox";
import { defineService } from "@outer-pale/chassis-core";
import { routeMeta } from "@outer-pale/chassis-http";
import { routes } from "./routes.ts";

const here = new URL("..", import.meta.url).pathname;

export const service = defineService({
  name: "contract-fixture",
  config: { schema: Type.Object({}), file: `${here}config.yaml` },
  http: { routes: routeMeta(routes) },
});

await service.start();
