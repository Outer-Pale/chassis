import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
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
