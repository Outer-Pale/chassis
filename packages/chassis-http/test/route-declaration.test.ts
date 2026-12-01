import Type from "typebox";
import { describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { RouteError, checkRoutes, http, routeMeta, type RouteDeclaration } from "@outer-pale/chassis-http";
import { auth } from "./helpers.js";

const body = Type.Object({ name: Type.String() });
const ok = Type.Object({ ok: Type.Boolean() });

const route = (over: Partial<RouteDeclaration>): RouteDeclaration => ({
  method: "POST",
  path: "/v1/things",
  auth: "internal",
  callers: "person",
  schema: { body, response: { 200: ok } },
  handler: () => ({ ok: true }),
  ...over,
});

describe("route idempotency declaration (ID-8, D-08)", () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
    it(`${method} with no idempotent is refused with its method and path`, () => {
      expect(checkRoutes([route({ method })], "sample")).toEqual([
        `${method} /v1/things: idempotent must be 'required', 'optional' or 'none'`,
      ]);
    });
  }

  it("'required' and 'optional' are accepted on an ordinary route", () => {
    expect(checkRoutes([route({ idempotent: "required" }), route({ method: "PUT", idempotent: "optional" })], "sample")).toEqual([]);
  });

  it("'none' is accepted on a none-internal route in edge-auth", () => {
    expect(checkRoutes([route({ auth: "none-internal", idempotent: "none" })], "edge-auth")).toEqual([]);
  });

  it("'none' is accepted on an internal route in permissions", () => {
    expect(checkRoutes([route({ idempotent: "none" })], "permissions")).toEqual([]);
  });

  it("'none' is refused on an internal route in sample", () => {
    expect(checkRoutes([route({ idempotent: "none" })], "sample")).toEqual([
      "POST /v1/things: 'none' is only allowed on none-internal routes or in permissions",
    ]);
  });

  it("a GET with no idempotent is accepted and maps to true in the declarations", () => {
    const get = route({ method: "GET", path: "/v1/things", schema: { response: { 200: ok } } });
    expect(checkRoutes([get], "sample")).toEqual([]);
    expect(routeMeta([get])[0]?.idempotent).toBe(true);
  });

  it("routeMeta maps required and optional to true and none to false", () => {
    const meta = routeMeta([
      route({ idempotent: "required" }),
      route({ idempotent: "optional" }),
      route({ idempotent: "none" }),
    ]);
    expect(meta.map((m) => m.idempotent)).toEqual([true, true, false]);
  });

  it("http() throws RouteError before listening for a refused route", async () => {
    await expect(
      http({
        routes: [route({})],
        logger: createChassisLogger({ service: "sample", write: () => undefined }),
        auth: { ...auth, audience: "sample" },
        lifecycle: createLifecycle(),
      }),
    ).rejects.toBeInstanceOf(RouteError);
  });
});
