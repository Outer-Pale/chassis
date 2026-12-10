import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { chassisVersion } from "../src/version.js";

describe("chassisVersion", () => {
  it("is the version in chassis-core's package.json, never a constant", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(chassisVersion).toBe(pkg.version);
    expect(chassisVersion).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe("chassis version", () => {
  it("prints the installed chassis version and exits 0", async () => {
    const { main } = await import("../src/cli/main.js");
    let out = "";
    const code = await main(["version"], (s) => {
      out += s;
    });
    expect(code).toBe(0);
    expect(out).toBe(`${chassisVersion}\n`);
  });
});
