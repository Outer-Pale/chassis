import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { buildOpenApi, renderOpenApi } from "@outer-pale/chassis-http";
// The contract fixture's own routes: the same ones its committed spec was exported from.
import { routes } from "../../../fixtures/contract/svc/src/routes.ts";

const fixture = new URL("../../../fixtures/contract/svc/", import.meta.url).pathname;
const bin = new URL("../../chassis-core/bin/chassis.js", import.meta.url).pathname;
const committed = join(fixture, "contracts/contract-fixture/openapi.yaml");

describe("OpenAPI export (REQ-4.3)", () => {
  const doc = buildOpenApi({ name: "contract-fixture", routes }) as {
    openapi: string;
    paths: Record<string, Record<string, Record<string, unknown>>>;
    components: { schemas: { Problem: { properties: { type: { pattern: string } } } } };
  };

  it("is OpenAPI 3.1 with one operation per route", () => {
    expect(doc.openapi).toBe("3.1.0");
    expect(Object.keys(doc.paths).sort()).toEqual(["/v1/examples", "/v1/examples/{id}"]);
    expect(Object.keys(doc.paths["/v1/examples"] ?? {}).sort()).toEqual(["get", "post"]);
    expect(doc.paths["/v1/examples/{id}"]?.["get"]?.["operationId"]).toBe("getV1ExamplesById");
  });

  it("every operation has a Problem default response, and the Problem type keeps the D-09 base", () => {
    for (const item of Object.values(doc.paths)) {
      for (const op of Object.values(item)) {
        const responses = op["responses"] as Record<string, { content: Record<string, { schema: unknown }> }>;
        expect(responses["default"]?.content["application/problem+json"]?.schema).toEqual({
          $ref: "#/components/schemas/Problem",
        });
      }
    }
    expect(new RegExp(doc.components.schemas.Problem.properties.type.pattern).test("https://outer-pale.github.io/set-piece-project/problems/x")).toBe(true);
  });

  it("only the list route is marked as a list", () => {
    expect(doc.paths["/v1/examples"]?.["get"]?.["x-chassis-list"]).toBe(true);
    expect(doc.paths["/v1/examples"]?.["post"]?.["x-chassis-list"]).toBeUndefined();
    expect(doc.paths["/v1/examples/{id}"]?.["get"]?.["x-chassis-list"]).toBeUndefined();
  });

  it("is deterministic and valid YAML", () => {
    const a = renderOpenApi({ name: "contract-fixture", routes });
    expect(renderOpenApi({ name: "contract-fixture", routes: [...routes].reverse() })).toBe(a);
    expect(parse(a)).toEqual(JSON.parse(JSON.stringify(doc)));
  });

  it("`chassis openapi export` writes the committed file, byte for byte", () => {
    const out = mkdtempSync(join(tmpdir(), "chassis-openapi-"));
    const r = spawnSync("node", [bin, "openapi", "export", "--service", join(fixture, "src/main.ts"), "--routes", join(fixture, "src/routes.ts"), "--out", out], {
      encoding: "utf8",
      cwd: fixture,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(join(out, "contract-fixture", "openapi.yaml"), "utf8")).toBe(readFileSync(committed, "utf8"));
  });
});
