// Run with `node test/fixtures/none-internal-svc.ts`. FIXTURE_NAME is the service name; FIXTURE_PORT picks the port.
// It declares one `none-internal` route, which only a service named `edge-auth` may do.
import Type from "typebox";
import { defineService } from "@outer-pale/chassis-core";
import { http, type RouteDeclaration } from "@outer-pale/chassis-http";

const name = process.env["FIXTURE_NAME"] as string;
const here = new URL(".", import.meta.url).pathname;

const routes: RouteDeclaration[] = [
  {
    method: "GET",
    path: "/.well-known/jwks.json",
    auth: "none-internal",
    callers: "service",
    idempotent: "optional",
    schema: { response: { 200: Type.Object({ keys: Type.Array(Type.String()) }) } },
    handler: () => ({ keys: [] }),
  },
];

const service = defineService({
  name,
  config: { schema: Type.Object({ greeting: Type.String() }), file: `${here}config.yaml` },
  http: { routes },
});

const { logger } = await service.start();
const app = await http({
  routes,
  logger,
  auth: { audience: name, issuer: "http://edge-auth:8080", jwksUrl: "http://127.0.0.1:1/jwks" },
});
await app.listen({ port: Number(process.env["FIXTURE_PORT"]), host: "127.0.0.1" });
logger.info({ event: "fixture.ready" }, "ready");
