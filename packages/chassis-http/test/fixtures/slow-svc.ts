// Run with `node test/fixtures/slow-svc.ts`. FIXTURE_PORT picks the port; FIXTURE_SLOW_MS sets how long GET /v1/slow takes.
import Type from "typebox";
import { defineService } from "@outer-pale/chassis-core";
import { http, type RouteDeclaration } from "@outer-pale/chassis-http";

const here = new URL(".", import.meta.url).pathname;

const routes: RouteDeclaration[] = [
  {
    method: "GET",
    path: "/v1/slow",
    auth: "internal",
    callers: "person",
    idempotent: "optional",
    schema: { response: { 200: Type.Object({ done: Type.Boolean() }) } },
    handler: async (request) => {
      await new Promise((resolve) => setTimeout(resolve, Number(process.env["FIXTURE_SLOW_MS"] ?? 10_000)));
      request.log.info({ event: "fixture.slow.done" }, "slow request finished");
      return { done: true };
    },
  },
];

const service = defineService({
  name: "slow-svc",
  config: { schema: Type.Object({ greeting: Type.String() }), file: `${here}config.yaml` },
  http: { routes: [] },
});

const { logger } = await service.start();
const app = await http({
  routes,
  logger,
  auth: { audience: "slow-svc", issuer: process.env["AUTH__ISSUER"] as string, jwksUrl: process.env["AUTH__JWKS_URL"] as string },
});
await app.listen({ port: Number(process.env["FIXTURE_PORT"]), host: "127.0.0.1" });
logger.info({ event: "fixture.ready" }, "ready");
