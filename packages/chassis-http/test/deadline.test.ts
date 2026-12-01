import Type from "typebox";
import { describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { auth, authed } from "./helpers.js";
import { CHASSIS_DEADLINE, http, requestSignal, type RouteDeclaration } from "@outer-pale/chassis-http";

const ok = Type.Object({ ok: Type.Boolean() });

async function build(handler: RouteDeclaration["handler"], extra: Partial<RouteDeclaration> = {}) {
  const lines: Record<string, unknown>[] = [];
  const logger = createChassisLogger({ service: "t", write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
  const route: RouteDeclaration = {
    method: "GET",
    path: "/v1/x",
    auth: "internal",
    callers: "person",
    idempotent: "optional",
    schema: { response: { 200: ok } },
    handler,
    ...extra,
  };
  const app = await http({ routes: [route], logger, auth, lifecycle: createLifecycle() });
  const reports = () => lines.filter((l) => l["event"] === "chassis.http.unhandled_error");
  return { app, reports };
}

describe("request deadline (REQ-4.7, REQ-4.9, IDN-04)", () => {
  it("verified token with budget 0: 504, handler never runs, no report", async () => {
    let calls = 0;
    const { app, reports } = await build(() => {
      calls += 1;
      return { ok: true };
    });
    const res = await app.inject({ method: "GET", url: "/v1/x", headers: { ...authed, "x-chassis-budget-ms": "0" } });
    expect(res.statusCode).toBe(504);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    expect(res.json()).toMatchObject({ code: "deadline-exceeded", status: 504, retryable: false });
    expect(calls).toBe(0);
    expect(reports()).toHaveLength(0);
    await app.close();
  });

  it("budget 0 without a valid token: 401, not 504", async () => {
    const { app } = await build(() => ({ ok: true }));
    const none = await app.inject({ method: "GET", url: "/v1/x", headers: { "x-chassis-budget-ms": "0" } });
    expect(none.statusCode).toBe(401);
    const bad = await app.inject({ method: "GET", url: "/v1/x", headers: { "x-chassis-internal-token": "nope", "x-chassis-budget-ms": "0" } });
    expect(bad.statusCode).toBe(401);
    await app.close();
  });

  it("a 100 ms budget aborts a handler waiting on the signal and answers 504 without a report", async () => {
    let aborted = false;
    const { app, reports } = await build(async (request) => {
      const signal = requestSignal(request);
      await new Promise<void>((_, reject) =>
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(signal.reason as Error);
        }),
      );
      return { ok: true };
    });
    const res = await app.inject({ method: "GET", url: "/v1/x", headers: { ...authed, "x-chassis-budget-ms": "100" } });
    expect(res.statusCode).toBe(504);
    expect(res.json()).toMatchObject({ code: "deadline-exceeded", retryable: false });
    expect(aborted).toBe(true);
    expect(reports()).toHaveLength(0);
    await app.close();
  });

  it("a handler that ignores the signal still gets 504 at the deadline", async () => {
    const { app } = await build(() => new Promise(() => undefined));
    const res = await app.inject({ method: "GET", url: "/v1/x", headers: { ...authed, "x-chassis-budget-ms": "50" } });
    expect(res.statusCode).toBe(504);
    await app.close();
  });

  it("no budget header: the route's own timeoutMs applies", async () => {
    const { app } = await build(() => new Promise(() => undefined), { timeoutMs: 80 });
    const res = await app.inject({ method: "GET", url: "/v1/x", headers: authed });
    expect(res.statusCode).toBe(504);
    await app.close();
  });

  it("a request inside its budget is answered normally, and an empty budget header is ignored", async () => {
    const { app } = await build(() => ({ ok: true }));
    const a = await app.inject({ method: "GET", url: "/v1/x", headers: { ...authed, "x-chassis-budget-ms": "5000" } });
    expect(a.statusCode).toBe(200);
    const b = await app.inject({ method: "GET", url: "/v1/x", headers: { ...authed, "x-chassis-budget-ms": "" } });
    expect(b.statusCode).toBe(200);
    await app.close();
  });
  it("exposes the absolute deadline on verified requests only (D-04)", async () => {
    const seen: Record<string, unknown> = {};
    const { app } = await build((request) => {
      seen["verified"] = (request as unknown as Record<symbol, unknown>)[CHASSIS_DEADLINE];
      return { ok: true };
    }, { timeoutMs: 5000 });
    app.addHook("onResponse", async (request) => {
      if (request.url.startsWith("/livez")) seen["health"] = (request as unknown as Record<symbol, unknown>)[CHASSIS_DEADLINE];
    });
    const before = Date.now();
    await app.inject({ method: "GET", url: "/v1/x", headers: authed });
    await app.inject({ method: "GET", url: "/livez" });
    expect(Symbol.keyFor(CHASSIS_DEADLINE)).toBe("chassis.deadline");
    const deadline = seen["verified"] as number;
    expect(deadline).toBeGreaterThanOrEqual(before + 5000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 5000);
    expect(seen["health"]).toBeUndefined();
    await app.close();
  });
});
