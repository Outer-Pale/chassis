import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Type from "typebox";
import { describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { RouteError, checkRoutes, http, type RouteDeclaration } from "@outer-pale/chassis-http";
import { auth } from "./helpers.js";

const main = new URL("./fixtures/none-internal-svc.ts", import.meta.url).pathname;

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

const jwksRoute: RouteDeclaration = {
  method: "GET",
  path: "/.well-known/jwks.json",
  auth: "none-internal",
  callers: "service",
  idempotent: "optional",
  schema: { response: { 200: Type.Object({ keys: Type.Array(Type.String()) }) } },
  handler: () => ({ keys: [] }),
};

const build = (service: string, routes: RouteDeclaration[]) =>
  http({
    routes,
    logger: createChassisLogger({ service, write: () => undefined }),
    auth: { ...auth, audience: service },
    lifecycle: createLifecycle(),
  });

describe("none-internal routes (REQ-5.5)", () => {
  it("a service named edge-auth answers a none-internal route with no token", async () => {
    const app = await build("edge-auth", [jwksRoute]);
    const res = await app.inject({ method: "GET", url: "/.well-known/jwks.json" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ keys: [] });
    await app.close();
  });

  it("an internal route of edge-auth still needs a token", async () => {
    const app = await build("edge-auth", [jwksRoute, { ...jwksRoute, path: "/v1/other", auth: "internal" }]);
    expect((await app.inject({ method: "GET", url: "/.well-known/jwks.json" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/v1/other" })).statusCode).toBe(401);
    await app.close();
  });

  it("another service is refused at registration, naming the route", async () => {
    await expect(build("other", [jwksRoute])).rejects.toBeInstanceOf(RouteError);
    await expect(build("other", [jwksRoute])).rejects.toThrow(/GET \/\.well-known\/jwks\.json: none-internal is only allowed in edge-auth/);
    expect(checkRoutes([jwksRoute])).toHaveLength(1);
    expect(checkRoutes([jwksRoute], "edge-auth")).toEqual([]);
  });

  it("a process named `other` with a none-internal route exits non-zero; one named edge-auth starts", async () => {
    const run = async (name: string) => {
      const port = await freePort();
      const child = spawn("node", [main], { env: { ...process.env, FIXTURE_NAME: name, FIXTURE_PORT: String(port) } });
      let out = "";
      let err = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      const code = await new Promise<number | null>((resolve) => {
        child.on("exit", (c) => resolve(c));
        const poll = setInterval(() => {
          if (out.includes("fixture.ready")) {
            clearInterval(poll);
            fetch(`http://127.0.0.1:${port}/.well-known/jwks.json`)
              .then(async (r) => {
                out += `STATUS ${r.status}`;
                child.kill("SIGTERM");
              })
              .catch(() => child.kill("SIGKILL"));
          }
        }, 50);
        child.on("exit", () => clearInterval(poll));
      });
      return { code, out, err };
    };
    const refused = await run("other");
    expect(refused.code).not.toBe(0);
    expect(refused.code).not.toBeNull();
    expect(refused.out + refused.err).toContain("GET /.well-known/jwks.json: none-internal is only allowed in edge-auth");
    const edge = await run("edge-auth");
    expect(edge.out).toContain("STATUS 200");
  }, 30_000);
});

describe("none-internal routes in the OpenAPI document (REQ-5.5)", () => {
  it("are listed like any other route", async () => {
    const { buildOpenApi } = await import("@outer-pale/chassis-http");
    const doc = buildOpenApi({ name: "edge-auth", routes: [jwksRoute] }) as { paths: Record<string, Record<string, unknown>> };
    expect(Object.keys(doc.paths["/.well-known/jwks.json"] ?? {})).toEqual(["get"]);
  });
});
