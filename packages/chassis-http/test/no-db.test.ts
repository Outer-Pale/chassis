import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Type from "typebox";
import { describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { http, type RouteDeclaration } from "@outer-pale/chassis-http";
import { auth } from "./helpers.js";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));

function jsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? jsFiles(`${dir}${e.name}/`) : e.name.endsWith(".js") ? [`${dir}${e.name}`] : []));
}

describe("chassis-http without chassis-db (D-04)", () => {
  it("an edge-auth-like app with POST routes declared 'none' serves with no db option", async () => {
    const route: RouteDeclaration = {
      method: "POST",
      path: "/v1/token",
      auth: "none-internal",
      callers: "service",
      idempotent: "none",
      schema: { body: Type.Object({ a: Type.Number() }), response: { 200: Type.Object({ a: Type.Number() }) } },
      handler: (request) => request.body,
    };
    const app = await http({
      routes: [route],
      logger: createChassisLogger({ service: "edge-auth", write: () => undefined }),
      auth: { ...auth, audience: "edge-auth" },
      lifecycle: createLifecycle(),
    });
    // An Idempotency-Key is not looked at: no store, no protocol.
    const res = await app.inject({ method: "POST", url: "/v1/token", headers: { "idempotency-key": "short" }, payload: { a: 1 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ a: 1 });
    await app.close();
  });

  it("no built file imports @outer-pale/chassis-db at run time", () => {
    const files = jsFiles(dist);
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) expect(readFileSync(f, "utf8"), f).not.toMatch(/(?:from|import)\s*\(?\s*["']@outer-pale\/chassis-db/);
  });

  it("the published peer dependency is optional", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { peerDependenciesMeta: Record<string, { optional?: boolean }> };
    expect(pkg.peerDependenciesMeta["@outer-pale/chassis-db"]?.optional).toBe(true);
  });
});
