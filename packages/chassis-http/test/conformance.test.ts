import { describe, expect, it } from "vitest";
import Type from "typebox";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { http, type RouteDeclaration } from "@outer-pale/chassis-http";
import { conformance, TEST_ISSUER } from "@outer-pale/chassis-testing";
import { fixtureService } from "./fixtures/conformance-svc.js";

const noneInternalRoute: RouteDeclaration = {
  method: "GET",
  path: "/.well-known/jwks.json",
  auth: "none-internal",
  callers: "service",
  idempotent: "optional",
  schema: { response: { 200: Type.Object({ keys: Type.Array(Type.String()) }) } },
  handler: () => ({ keys: [] }),
};

conformance(fixtureService, { routes: [{ method: "GET", url: "/v1/examples/1" }] });

describe("the conformance suite is complete", () => {
  it("the six checks of REQ-4.12 are registered by name", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../../chassis-testing/src/conformance.ts", import.meta.url), "utf8");
    for (const name of [
      "identity: forged header ignored",
      "identity: ID token refused",
      "identity: wrong aud refused",
      "identity: HS256 refused",
      "problem: shape",
      "deadline: 504",
    ]) {
      expect(source).toContain(`it("${name}"`);
    }
  });
});

// A permissions style service: its one route takes service tokens only (callers: "service"), so the route's valid
// token carries a service caller's claims, and every check runs against it (skeleton review M5).
const serviceOnlyRoute: RouteDeclaration = {
  method: "POST",
  path: "/v1/grants",
  auth: "internal",
  callers: "service",
  idempotent: "optional",
  schema: { body: Type.Object({ object: Type.String() }), response: { 200: Type.Object({ ok: Type.Boolean() }) } },
  handler: () => ({ ok: true }),
};
conformance(
  {
    name: "service-only",
    build: (jwks) =>
      http({
        routes: [serviceOnlyRoute],
        logger: createChassisLogger({ service: "service-only", write: () => undefined }),
        auth: { audience: "service-only", issuer: TEST_ISSUER, jwksUrl: jwks.url },
        lifecycle: createLifecycle(),
      }),
  },
  { routes: [{ method: "POST", url: "/v1/grants", payload: { object: "x" }, claims: { sub: "svc:sample", client_id: "svc:sample" } }] },
);

// An edge-auth style service: every route is none-internal, so every token check is skipped, with the reason in its name.
conformance(
  {
    name: "edge-auth",
    build: (jwks) =>
      http({
        routes: [noneInternalRoute],
        logger: createChassisLogger({ service: "edge-auth", write: () => undefined }),
        auth: { audience: "edge-auth", issuer: TEST_ISSUER, jwksUrl: jwks.url },
        lifecycle: createLifecycle(),
      }),
  },
  { routes: [{ method: "GET", url: "/.well-known/jwks.json", auth: "none-internal" }] },
);
