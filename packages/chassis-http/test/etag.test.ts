import Type from "typebox";
import { describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { auth, authed } from "./helpers.js";
import { http, ifMatch, setEtag, type RouteDeclaration } from "@outer-pale/chassis-http";

const Body = Type.Object({ ok: Type.Boolean() });
const Seen = Type.Object({ version: Type.Number() });

async function build(extra: RouteDeclaration[] = []) {
  const lines: Record<string, unknown>[] = [];
  const logger = createChassisLogger({ service: "t", write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
  const routes: RouteDeclaration[] = [
    {
      method: "GET",
      path: "/v1/x",
      auth: "internal",
      callers: "person",
      idempotent: "optional",
      schema: { response: { 200: Body } },
      handler: (_request, reply) => {
        setEtag(reply, 3);
        return { ok: true };
      },
    },
    {
      method: "PATCH",
      path: "/v1/x",
      auth: "internal",
      callers: "person",
      idempotent: "optional",
      schema: { body: Body, response: { 200: Seen } },
      handler: (request) => ({ version: ifMatch(request) }),
    },
    ...extra,
  ];
  const app = await http({ routes, logger, auth, lifecycle: createLifecycle() });
  return { app, lines };
}

const patch = (headers: Record<string, string>) => ({
  method: "PATCH" as const,
  url: "/v1/x",
  headers: { ...authed, ...headers },
  payload: { ok: true },
});

describe("ETag and If-Match (AG-5, D-18)", () => {
  it("tracer: a read sends the strong ETag and a change without If-Match is 428", async () => {
    const { app } = await build();
    const get = await app.inject({ method: "GET", url: "/v1/x", headers: authed });
    expect(get.statusCode).toBe(200);
    expect(get.headers["etag"]).toBe('"3"');
    const res = await app.inject(patch({}));
    expect(res.statusCode).toBe(428);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    expect(res.json()).toMatchObject({ code: "precondition-required", status: 428 });
    await app.close();
  });

  it('accepts one strong numeric validator: "3" gives 3', async () => {
    const { app } = await build();
    const res = await app.inject(patch({ "if-match": '"3"' }));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ version: 3 });
    await app.close();
  });

  it.each(['W/"3"', "*", '"3", "4"', "abc", '"abc"', '""'])("If-Match %s is 412 precondition-failed", async (value) => {
    const { app } = await build();
    const res = await app.inject(patch({ "if-match": value }));
    expect(res.statusCode).toBe(412);
    expect(res.json()).toMatchObject({ code: "precondition-failed", status: 412 });
    await app.close();
  });

  it("a thrown chassis.problem marker becomes that Problem, with no report", async () => {
    const marked = (status: number, code: string, retryable?: boolean): RouteDeclaration => ({
      method: "GET",
      path: `/v1/m${status}`,
      auth: "internal",
      callers: "person",
      idempotent: "optional",
      schema: { response: { 200: Body } },
      handler: () => {
        throw Object.assign(new Error("secret internal detail"), {
          [Symbol.for("chassis.problem")]: { status, code, ...(retryable === undefined ? {} : { retryable }) },
        });
      },
    });
    const { app, lines } = await build([marked(412, "precondition-failed", true), marked(404, "not-found"), marked(500, "boom")]);
    const stale = await app.inject({ method: "GET", url: "/v1/m412", headers: authed });
    expect(stale.statusCode).toBe(412);
    expect(stale.json()).toMatchObject({ code: "precondition-failed", status: 412, retryable: true });
    expect(stale.body).not.toContain("secret");
    const missing = await app.inject({ method: "GET", url: "/v1/m404", headers: authed });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: "not-found", retryable: false });
    expect(lines.filter((l) => l["event"] === "chassis.http.unhandled_error")).toHaveLength(0);
    // A marker outside 4xx is an ordinary 500 with a report and no detail.
    const bad = await app.inject({ method: "GET", url: "/v1/m500", headers: authed });
    expect(bad.statusCode).toBe(500);
    expect(bad.json()).toMatchObject({ code: "internal-error" });
    expect(bad.body).not.toContain("secret");
    expect(lines.filter((l) => l["event"] === "chassis.http.unhandled_error")).toHaveLength(1);
    await app.close();
  });
});
