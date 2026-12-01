import { describe, expect, it } from "vitest";
import { compareRevisions } from "../src/schema-compat.js";

const base = {
  type: "object",
  properties: {
    id: { type: "string" },
    tags: { type: "array", items: { type: "object", properties: { k: { type: "string" } }, required: ["k"] } },
    n: { type: "integer", minimum: 1, maximum: 10 },
    u: { anyOf: [{ type: "string" }, { type: "null" }] },
  },
  required: ["id"],
};
const clone = (): typeof base => JSON.parse(JSON.stringify(base)) as typeof base;

describe("compareRevisions", () => {
  it("accepts an identical schema and a new optional property", () => {
    expect(compareRevisions(base, base)).toEqual([]);
    const next = clone();
    (next.properties as Record<string, unknown>).extra = { type: "string" };
    expect(compareRevisions(base, next)).toEqual([]);
  });

  it("accepts a relaxed constraint and a dropped required property", () => {
    const next = clone();
    next.properties.n = { type: "integer", minimum: 0, maximum: 20 } as never;
    next.required = [];
    expect(compareRevisions(base, next)).toEqual([]);
  });

  it("recurses into array items", () => {
    const next = clone();
    next.properties.tags.items.required = ["k", "z"];
    expect(compareRevisions(base, next)).toEqual(["#/properties/tags/items: z is newly required"]);
  });

  it("rejects a tightened range", () => {
    const next = clone();
    next.properties.n = { type: "integer", minimum: 2, maximum: 5 } as never;
    expect(compareRevisions(base, next)).toEqual(["#/properties/n: minimum raised or added", "#/properties/n: maximum lowered or added"]);
  });

  it("rejects a union that loses a branch", () => {
    const next = clone();
    next.properties.u = { anyOf: [{ type: "string" }] } as never;
    expect(compareRevisions(base, next)).toEqual(["#/properties/u/anyOf/1: no compatible branch in the new revision"]);
  });

  it("rejects a new const, format or enum where there was none", () => {
    const next = clone();
    next.properties.id = { type: "string", format: "uuid" } as never;
    expect(compareRevisions(base, next)).toEqual(["#/properties/id: format changed or added"]);
  });

  it("fails closed on keywords outside the subset", () => {
    for (const extra of [{ patternProperties: {} }, { oneOf: [] }, { $ref: "#/x" }, { additionalProperties: false }]) {
      const reasons = compareRevisions(base, { ...base, ...extra });
      expect(reasons.length).toBeGreaterThan(0);
      expect(reasons.every((r) => r.startsWith("unknown keyword"))).toBe(true);
    }
    expect(compareRevisions(base, { ...base, additionalProperties: true })).toEqual([]);
  });
});
