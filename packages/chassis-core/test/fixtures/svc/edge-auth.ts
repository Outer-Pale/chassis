// Run with `node test/fixtures/svc/edge-auth.ts`. A service named edge-auth with one none-internal route, for the export test.
import Type from "typebox";
import { defineService } from "@outer-pale/chassis-core";

const here = new URL(".", import.meta.url).pathname;

export const service = defineService({
  name: "edge-auth",
  config: { schema: Type.Object({ greeting: Type.String() }), file: `${here}config.yaml` },
  uses: [],
  http: {
    routes: [
      { method: "GET", path: "/.well-known/jwks.json", auth: "none-internal", callers: "service", idempotent: true },
      { method: "POST", path: "/v1/authorize", auth: "none-internal", callers: "service", idempotent: false },
    ],
  },
});
