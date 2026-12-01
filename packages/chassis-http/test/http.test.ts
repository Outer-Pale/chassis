import { Agent, request } from "node:http";
import type { AddressInfo } from "node:net";
import Type from "typebox";
import { describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { auth, authed } from "./helpers.js";
import { RouteError, http, routeMeta, type RouteDeclaration } from "@outer-pale/chassis-http";

const echo = Type.Object({ ok: Type.Boolean() });

const route = (over: Partial<RouteDeclaration> = {}): RouteDeclaration => ({
  method: "GET",
  path: "/v1/things",
  auth: "internal",
  callers: "person",
  idempotent: "optional",
  schema: { response: { 200: echo } },
  handler: () => ({ ok: true }),
  ...over,
});

function build(routes: RouteDeclaration[]) {
  const lines: Record<string, unknown>[] = [];
  const logger = createChassisLogger({ service: "t", write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
  return { lines, app: http({ routes, logger, auth, lifecycle: createLifecycle() }) };
}

describe("http() preset (REQ-4.1, REQ-4.2, REQ-4.14)", () => {
  it("options include keepAliveTimeout 65000 and the C0005 5.1 values; @fastify/otel is registered", async () => {
    const app = await build([route()]).app;
    expect(app.initialConfig).toMatchObject({
      keepAliveTimeout: 65_000,
      connectionTimeout: 10_000,
      requestTimeout: 15_000,
      bodyLimit: 1_048_576,
    });
    expect(app.hasPlugin("@fastify/otel")).toBe(true);
    await app.close();
  });

  it("a request with x-request-id: forged logs the trace id, not forged", async () => {
    const { app: pending, lines } = build([route()]);
    const app = await pending;
    const forged = await app.inject({ method: "GET", url: "/v1/things", headers: { ...authed, "x-request-id": "forged" } });
    expect(forged.statusCode).toBe(200);
    const traced = await app.inject({
      method: "GET",
      url: "/v1/things",
      headers: { ...authed, traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", "x-request-id": "forged" },
    });
    expect(traced.statusCode).toBe(200);
    expect(JSON.stringify(lines)).not.toContain("forged");
    const ids = lines.map((l) => l["trace_id"]).filter((v): v is string => typeof v === "string");
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(ids).toContain("4bf92f3577b34da6a3ce929d0e0e4736");
    await app.close();
  });

  it("a route without a response schema stops start-up; prefixItems is enforced", async () => {
    const bare = build([route({ schema: {} as never })]).app;
    await expect(bare).rejects.toBeInstanceOf(RouteError);
    await expect(bare).rejects.toThrow(/GET \/v1\/things: no response schema/);
    const noBody = build([route({ method: "POST", schema: { response: { 200: echo } } })]).app;
    await expect(noBody).rejects.toThrow(/no body schema/);

    const app = await build([
      route({
        method: "POST",
        path: "/v1/pairs",
        schema: { body: Type.Tuple([Type.String(), Type.Number()]), response: { 200: echo } },
      }),
    ]).app;
    const post = (payload: unknown) => app.inject({ method: "POST", url: "/v1/pairs", payload: payload as object, headers: authed });
    expect((await post(["a", 1])).statusCode).toBe(200);
    expect((await post([1, "a"])).statusCode).toBe(400);
    expect((await post(["a", 1, 2])).statusCode).toBe(400);
    await app.close();
  });

  it("a route timeout of 19000 ms is a config error and 18000 is accepted", async () => {
    await expect(build([route({ timeoutMs: 19_000 })]).app).rejects.toThrow(/timeoutMs 19000 is above the 18000 ms limit/);
    const app = await build([route({ timeoutMs: 18_000 })]).app;
    expect(app.initialConfig.requestTimeout).toBe(18_000);
    expect(routeMeta([route({ timeoutMs: 18_000 })])[0]?.timeoutMs).toBe(18_000);
    await app.close();
  });

  it(
    "an idle keep-alive socket held longer than connectionTimeout is reused (Pitfall 6)",
    async () => {
      const app = await build([route()]).app;
      await app.listen({ port: 0, host: "127.0.0.1" });
      let connections = 0;
      app.server.on("connection", () => (connections += 1));
      const port = (app.server.address() as AddressInfo).port;
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      const get = () =>
        new Promise<number>((resolve, reject) => {
          const req = request({ host: "127.0.0.1", port, path: "/v1/things", agent, headers: authed }, (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          });
          req.on("error", reject);
          req.end();
        });
      expect(await get()).toBe(200);
      await new Promise((r) => setTimeout(r, 11_000));
      expect(await get()).toBe(200);
      expect(connections).toBe(1);
      agent.destroy();
      await app.close();
    },
    30_000,
  );
});
