import { describe, expect, it } from "vitest";
import { conformance } from "@outer-pale/chassis-testing";
import { fixtureService } from "./fixtures/conformance-svc.js";

conformance(fixtureService, { routes: [{ method: "GET", url: "/v1/examples/1" }] });

describe("the conformance suite is complete", () => {
  it("the six checks of REQ-4.12 are registered by name", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../../chassis-testing/src/conformance.ts", import.meta.url), "utf8");
    for (const name of [
      "identity: forged header ignored",
      "identity: ID token refused",
      "identity: wrong aud refused",
      "identity: HS256 refused",
      "problem: shape",
      "deadline: 504",
    ]) {
      expect(source).toContain(`it("${name}"`);
    }
  });
});
