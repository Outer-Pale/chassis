// A service with one declared secret, for `chassis config describe`.
import Type from "typebox";
import { defineService } from "@outer-pale/chassis-core";

const here = new URL(".", import.meta.url).pathname;

defineService({
  name: "sample",
  config: {
    schema: Type.Object({ greeting: Type.String() }),
    file: `${here}config.yaml`,
    secrets: ["db-password"],
    secretsRoot: `${here}secrets`,
  },
  http: { routes: [] },
});
