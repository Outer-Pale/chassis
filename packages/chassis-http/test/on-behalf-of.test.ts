import Type from "typebox";
import { describe, expect, it } from "vitest";
import { mintInternalToken } from "@outer-pale/chassis-testing";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { ON_BEHALF_OF, checkRoutes, http, type RouteDeclaration } from "@outer-pale/chassis-http";
import { auth, jwks } from "./helpers.js";

const PERSON = "22222222-2222-4222-8222-222222222222";
const aud = "permissions";
const authz = { ...auth, audience: aud };
const service = {
  "x-chassis-internal-token": await mintInternalToken({ aud, sub: "svc:sample", client_id: "svc:sample" }, { jwks }),
};
const person = { "x-chassis-internal-token": await mintInternalToken({ aud }, { jwks }) };

const body = Type.Object({ object: Type.String() }, { additionalProperties: false });
const reply = Type.Object({ sub: Type.String(), actor: Type.Union([Type.Null(), Type.Object({ id: Type.String(), via: Type.String() })]) });

const route = (over: Partial<RouteDeclaration> = {}): RouteDeclaration => ({
  method: "POST",
  path: "/v1/grants",
  auth: "internal",
  callers: "both",
  idempotent: "optional",
  acceptsOnBehalfOf: true,
  schema: { body, response: { 200: reply } },
  handler: (request) => ({
    sub: request.caller.sub,
    actor: ((request as unknown as Record<symbol, unknown>)[ON_BEHALF_OF] as { id: string; via: string } | undefined) ?? null,
  }),
  ...over,
});

const build = (routes: RouteDeclaration[], name = aud) =>
  http({ routes, logger: createChassisLogger({ service: name, write: () => undefined }), auth: { ...authz, audience: name }, lifecycle: createLifecycle() });

const post = (app: Awaited<ReturnType<typeof build>>, headers: object, payload: unknown) =>
  app.inject({ method: "POST", url: "/v1/grants", headers, payload: payload as object });

describe("acceptsOnBehalfOf (D-23)", () => {
  it("on-behalf-of-refused-outside-permissions: checkRoutes lists the route unless the service is permissions", async () => {
    expect(checkRoutes([route()], "sample")).toEqual(["POST /v1/grants: acceptsOnBehalfOf is only allowed in permissions"]);
    expect(checkRoutes([route()], "permissions")).toEqual([]);
    await expect(build([route()], "sample")).rejects.toThrow(/POST \/v1\/grants: acceptsOnBehalfOf is only allowed in permissions/);
  });

  it("on-behalf-of-sets-actor: the override is set and request.caller stays the service", async () => {
    const app = await build([route()]);
    const res = await post(app, service, { object: "o", onBehalfOf: PERSON });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ sub: "svc:sample", actor: { id: PERSON, via: "sample" } });
    await app.close();
  });

  it("a service call without onBehalfOf has no override", async () => {
    const app = await build([route()]);
    expect((await post(app, service, { object: "o" })).json()).toEqual({ sub: "svc:sample", actor: null });
    await app.close();
  });

  it("on-behalf-of-from-person-400: a person caller sending onBehalfOf is refused", async () => {
    const app = await build([route()]);
    const res = await post(app, person, { object: "o", onBehalfOf: PERSON });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "bad-request" });
    await app.close();
  });

  it("on-behalf-of-undeclared-400: a route without acceptsOnBehalfOf refuses the field", async () => {
    const app = await build([route({ acceptsOnBehalfOf: undefined })], "permissions");
    const res = await post(app, service, { object: "o", onBehalfOf: PERSON });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "bad-request" });
    await app.close();
  });

  it("on-behalf-of-not-a-uuid-400: a value that is not a UUID is refused", async () => {
    const app = await build([route()]);
    for (const bad of ["svc:other", "not-a-uuid", 7, null]) {
      expect((await post(app, service, { object: "o", onBehalfOf: bad })).statusCode).toBe(400);
    }
    await app.close();
  });
});
