import Type from "typebox";
import { describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { auth, authed } from "./helpers.js";
import {
  PROBLEM_TYPE_BASE,
  ProblemException,
  http,
  problem,
  type RouteDeclaration,
} from "@outer-pale/chassis-http";

const ok = Type.Object({ ok: Type.Boolean() });

const route = (over: Partial<RouteDeclaration>): RouteDeclaration => ({
  method: "GET",
  path: "/v1/x",
  auth: "internal",
  callers: "person",
  idempotent: "optional",
  schema: { response: { 200: ok } },
  handler: () => ({ ok: true }),
  ...over,
});

async function build(routes: RouteDeclaration[]) {
  const lines: Record<string, unknown>[] = [];
  const logger = createChassisLogger({ service: "t", write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
  const app = await http({ routes, logger, auth, lifecycle: createLifecycle() });
  const reports = () => lines.filter((l) => l["event"] === "chassis.http.unhandled_error");
  return { app, lines, reports };
}

describe("Problem Details (REQ-4.8, REQ-4.15)", () => {
  it("a thrown Error('secret detail') gives a 500 Problem without the text and exactly one report", async () => {
    const { app, lines, reports } = await build([
      route({
        path: "/v1/boom",
        handler: () => {
          throw new Error("secret detail");
        },
      }),
    ]);
    const res = await app.inject({ method: "GET", url: "/v1/boom", headers: authed });
    expect(res.statusCode).toBe(500);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    expect(res.body).not.toContain("secret detail");
    const body = res.json<Record<string, unknown>>();
    expect(body["type"]).toBe(`${PROBLEM_TYPE_BASE}internal-error`);
    expect(body["status"]).toBe(500);
    expect(body).not.toHaveProperty("detail");
    expect(body).not.toHaveProperty("tenant");
    expect(reports()).toHaveLength(1);
    expect(reports()[0]?.["exception.message"]).toBe("secret detail");
    expect(lines.filter((l) => l["level"] === "error" || l["level"] === 50)).toHaveLength(1);
    await app.close();
  });

  it("type URIs sit under the D-09 base", () => {
    expect(PROBLEM_TYPE_BASE).toBe("https://outer-pale.github.io/set-piece-project/problems/");
    expect(problem("document-locked", 409).type).toBe(`${PROBLEM_TYPE_BASE}document-locked`);
  });

  it("an invalid body gives 400 with errors[0].pointer", async () => {
    const { app, reports } = await build([
      route({
        method: "POST",
        path: "/v1/things",
        schema: { body: Type.Object({ name: Type.String() }), response: { 200: ok } },
      }),
    ]);
    const res = await app.inject({ method: "POST", url: "/v1/things", payload: { name: 5 }, headers: authed });
    expect(res.statusCode).toBe(400);
    const body = res.json<{ errors: { pointer: string }[]; code: string }>();
    expect(body.errors[0]?.pointer).toBe("/name");
    expect(body.code).toBe("validation-failed");
    expect(reports()).toHaveLength(0);
    await app.close();
  });

  it("a thrown 403 Problem gives no report", async () => {
    const { app, reports } = await build([
      route({ handler: () => { throw new ProblemException(problem("forbidden", 403)); } }),
    ]);
    const res = await app.inject({ method: "GET", url: "/v1/x", headers: authed });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ code: string }>().code).toBe("forbidden");
    expect(reports()).toHaveLength(0);
    await app.close();
  });

  it("a thrown 422 Problem gives no report", async () => {
    const { app, reports } = await build([
      route({ handler: () => { throw new ProblemException(problem("same-key-other-request", 422)); } }),
    ]);
    const res = await app.inject({ method: "GET", url: "/v1/x", headers: authed });
    expect(res.statusCode).toBe(422);
    expect(reports()).toHaveLength(0);
    await app.close();
  });

  it("an unknown path gives a 404 Problem and no report", async () => {
    const { app, reports } = await build([route({})]);
    const res = await app.inject({ method: "GET", url: "/nope", headers: authed });
    expect(res.statusCode).toBe(404);
    expect(res.json<{ code: string }>().code).toBe("not-found");
    expect(reports()).toHaveLength(0);
    await app.close();
  });

  it("with the OTLP endpoint unreachable the throwing route still answers 500", async () => {
    const before = process.env["OTEL_EXPORTER_OTLP_ENDPOINT"];
    process.env["OTEL_EXPORTER_OTLP_ENDPOINT"] = "http://127.0.0.1:9";
    try {
      const { app, reports } = await build([
        route({ handler: () => { throw new Error("boom"); } }),
      ]);
      const started = Date.now();
      const res = await app.inject({ method: "GET", url: "/v1/x", headers: authed });
      expect(res.statusCode).toBe(500);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(reports()).toHaveLength(1);
      await app.close();
    } finally {
      if (before === undefined) delete process.env["OTEL_EXPORTER_OTLP_ENDPOINT"];
      else process.env["OTEL_EXPORTER_OTLP_ENDPOINT"] = before;
    }
  });
});
