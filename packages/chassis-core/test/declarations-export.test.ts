import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chassisVersion } from "../src/version.js";

const bin = new URL("../bin/chassis.js", import.meta.url).pathname;
const main = new URL("./fixtures/svc/main.ts", import.meta.url).pathname;
const golden = new URL("./fixtures/declarations/sample.json", import.meta.url).pathname;

describe("chassis declarations export (REQ-3.16)", () => {
  it("writes contracts/<name>/declarations.json equal to the golden file, byte for byte", () => {
    const out = mkdtempSync(join(tmpdir(), "chassis-export-"));
    const r = spawnSync("node", [bin, "declarations", "export", "--service", main, "--out", out], {
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    expect(readFileSync(join(out, "sample", "declarations.json"), "utf8")).toBe(
      // The golden file records the chassis version it was written at; the export records the current one.
      readFileSync(golden, "utf8").replace('"chassisVersion": "0.1.0"', `"chassisVersion": "${chassisVersion}"`),
    );
  });

  it("does not start the service while exporting", () => {
    const out = mkdtempSync(join(tmpdir(), "chassis-export-"));
    const r = spawnSync("node", [bin, "declarations", "export", "--service", main, "--out", out], {
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(r.stdout).not.toContain("fixture.ready");
  });

  it("writes auth none-internal for a route declared that way (REQ-5.5)", () => {
    const out = mkdtempSync(join(tmpdir(), "chassis-export-"));
    const edge = new URL("./fixtures/svc/edge-auth.ts", import.meta.url).pathname;
    const r = spawnSync("node", [bin, "declarations", "export", "--service", edge, "--out", out], { encoding: "utf8" });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const doc = JSON.parse(readFileSync(join(out, "edge-auth", "declarations.json"), "utf8")) as {
      http: { routes: { path: string; auth: string; public: boolean }[] };
    };
    expect(doc.http.routes.map((x) => [x.path, x.auth, x.public])).toEqual([
      ["/.well-known/jwks.json", "none-internal", false],
      ["/v1/authorize", "none-internal", false],
    ]);
  });
});

describe("chassis declarations export: revision schemas (D-14, E7-S-1)", () => {
  const events = new URL("./fixtures/events-service/main.ts", import.meta.url).pathname;
  const run = (out: string, env: Record<string, string> = {}) =>
    spawnSync("node", [bin, "declarations", "export", "--service", events, "--out", out], {
      encoding: "utf8",
      env: { ...process.env, ...env },
    });

  it("export writes the revision file", () => {
    const out = mkdtempSync(join(tmpdir(), "chassis-export-"));
    const r = run(out);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const file = join(out, "sample", "schemas", "sample.example.created.v1", "1.json");
    const schema = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(schema).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { id: { type: "string" }, name: { type: "string" } },
      required: ["id", "name"],
    });
    expect(readFileSync(file, "utf8").endsWith("}\n")).toBe(true);
    // commands and audits get their revision files too
    expect(existsSync(join(out, "sample", "schemas", "sample.sink.ping.v1", "1.json"))).toBe(true);
    expect(existsSync(join(out, "sample", "schemas", "sample.audit.refused.v1", "1.json"))).toBe(true);
    // declarations.json carries no schema bodies
    const decl = readFileSync(join(out, "sample", "declarations.json"), "utf8");
    expect(decl).not.toContain('"schema"');
    expect(decl).toContain("sample.example.created.v1");
  });

  it("export refuses draft-07", () => {
    const out = mkdtempSync(join(tmpdir(), "chassis-export-"));
    const r = run(out, { FIXTURE_SCHEMA_DRAFT: "http://json-schema.org/draft-07/schema#" });
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/sample\.example\.created\.v1 rev 1.*2020-12/);
    expect(existsSync(join(out, "sample"))).toBe(false);
  });

  it("export refuses closed model", () => {
    const out = mkdtempSync(join(tmpdir(), "chassis-export-"));
    const r = run(out, { FIXTURE_CLOSED: "1" });
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/sample\.example\.created\.v1 rev 1.*additionalProperties: false/);
  });

  it("export is byte-identical twice", () => {
    const a = mkdtempSync(join(tmpdir(), "chassis-export-"));
    const b = mkdtempSync(join(tmpdir(), "chassis-export-"));
    expect(run(a).status).toBe(0);
    expect(run(b).status).toBe(0);
    const files = [
      "declarations.json",
      "asyncapi.yaml",
      "schemas/sample.example.created.v1/1.json",
      "schemas/sample.sink.ping.v1/1.json",
      "schemas/sample.audit.refused.v1/1.json",
    ];
    for (const f of files) expect(readFileSync(join(a, "sample", f), "utf8")).toBe(readFileSync(join(b, "sample", f), "utf8"));
  });
});
