import Type from "typebox";
import { describe, expect, it } from "vitest";
import { mintInternalToken } from "@outer-pale/chassis-testing";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { http, isServiceCaller, type RouteDeclaration } from "@outer-pale/chassis-http";
import { AUDIENCE, auth, jwks } from "./helpers.js";

const ok = Type.Object({ who: Type.String() });
const person = { "x-chassis-internal-token": await mintInternalToken({ aud: AUDIENCE }, { jwks }) };
const service = {
  "x-chassis-internal-token": await mintInternalToken({ aud: AUDIENCE, sub: "svc:sample", client_id: "svc:sample" }, { jwks }),
};

const route = (callers: "person" | "service" | "both"): RouteDeclaration => ({
  method: "GET",
  path: `/v1/${callers}`,
  auth: "internal",
  callers,
  schema: { response: { 200: ok } },
  handler: (request) => ({ who: request.caller.sub }),
});

const build = (routes: RouteDeclaration[]) =>
  http({ routes, logger: createChassisLogger({ service: AUDIENCE, write: () => undefined }), auth, lifecycle: createLifecycle() });

describe("declared caller kinds (D-18)", () => {
  it("callers: service route refuses a person and serves a service", async () => {
    const app = await build([route("service")]);
    const refused = await app.inject({ method: "GET", url: "/v1/service", headers: person });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: "forbidden", detail: "this route takes service-context tokens only" });
    const served = await app.inject({ method: "GET", url: "/v1/service", headers: service });
    expect(served.statusCode).toBe(200);
    expect(served.json()).toEqual({ who: "svc:sample" });
    await app.close();
  });

  it("callers-person-refuses-service: a callers person route answers 403 to a svc token", async () => {
    const app = await build([route("person")]);
    expect((await app.inject({ method: "GET", url: "/v1/person", headers: service })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/v1/person", headers: person })).statusCode).toBe(200);
    await app.close();
  });

  it("callers-both-serves-either: a callers both route answers 200 to each", async () => {
    const app = await build([route("both")]);
    for (const headers of [person, service]) {
      expect((await app.inject({ method: "GET", url: "/v1/both", headers })).statusCode).toBe(200);
    }
    await app.close();
  });

  it("a missing token is still 401, not 403", async () => {
    const app = await build([route("service")]);
    expect((await app.inject({ method: "GET", url: "/v1/service" })).statusCode).toBe(401);
    await app.close();
  });

  it("the service marker needs sub equal to client_id and the svc: form", () => {
    expect(isServiceCaller({ sub: "svc:sample", client_id: "svc:sample" })).toBe(true);
    expect(isServiceCaller({ sub: "svc:sample", client_id: "test-client" })).toBe(false);
    expect(isServiceCaller({ sub: "svc:Sample", client_id: "svc:Sample" })).toBe(false);
    expect(isServiceCaller({ sub: "11111111-1111-4111-8111-111111111111", client_id: "11111111-1111-4111-8111-111111111111" })).toBe(false);
  });
});
