import Type from "typebox";
import { afterAll, describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { http, InternalTokenClaims, type RouteDeclaration } from "@outer-pale/chassis-http";
import { AUDIENCE, auth, authed, jwks } from "./helpers.js";

const callerBody = Type.Object({
  sub: Type.String(),
  tenant: Type.String(),
  client_id: Type.String(),
  frozen: Type.Boolean(),
});

const whoami: RouteDeclaration = {
  method: "GET",
  path: "/v1/whoami",
  auth: "internal",
  callers: "person",
  idempotent: true,
  schema: { response: { 200: callerBody } },
  handler: (request) => ({
    sub: request.caller.sub,
    tenant: request.caller.tenant,
    client_id: request.caller.client_id,
    frozen: Object.isFrozen(request.caller),
  }),
};

async function build(routes: RouteDeclaration[] = [whoami], over: Partial<Parameters<typeof http>[0]> = {}) {
  const lines: Record<string, unknown>[] = [];
  const logger = createChassisLogger({ service: AUDIENCE, write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
  const app = await http({ routes, logger, auth, lifecycle: createLifecycle(), ...over });
  return { app, lines };
}

afterAll(() => jwks.close());

describe("internal token verification, tracer (REQ-4.4, REQ-4.5)", () => {
  it("a minted token reaches the route as a frozen req.caller", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/v1/whoami", headers: authed });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      sub: "11111111-1111-4111-8111-111111111111",
      tenant: "22222222-2222-4222-8222-222222222222",
      client_id: "test-client",
      frozen: true,
    });
    expect(InternalTokenClaims.type).toBe("object");
    await app.close();
  });
});
