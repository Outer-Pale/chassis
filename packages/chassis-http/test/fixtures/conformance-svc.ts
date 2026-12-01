import Type from "typebox";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { http, type RouteDeclaration } from "@outer-pale/chassis-http";
import { TEST_ISSUER, type ConformanceService } from "@outer-pale/chassis-testing";

/** A service with one example route, built the way a real service builds its instance. */
export const routes: RouteDeclaration[] = [
  {
    method: "GET",
    path: "/v1/examples/{id}",
    auth: "internal",
    callers: "person",
    idempotent: "optional",
    schema: {
      params: Type.Object({ id: Type.String() }),
      response: { 200: Type.Object({ id: Type.String() }) },
    },
    handler: (request) => ({ id: (request.params as { id: string }).id }),
  },
];

export const fixtureService: ConformanceService = {
  name: "fixture-svc",
  build: (jwks) =>
    http({
      routes,
      logger: createChassisLogger({ service: "fixture-svc", write: () => undefined }),
      auth: { audience: "fixture-svc", issuer: TEST_ISSUER, jwksUrl: jwks.url },
      lifecycle: createLifecycle(),
    }),
};
