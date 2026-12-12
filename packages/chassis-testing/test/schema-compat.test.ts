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

  // Skeleton review 03-09: a consumer may still validate with the old revision (design-checkpoint 4.2 step 1c), so the
  // old one must accept everything the new one allows. Relaxing is breaking; only an added optional property is not.
  it("rejects a relaxed constraint and a dropped required property", () => {
    const next = clone();
    next.properties.n = { type: "integer", minimum: 0, maximum: 20 } as never;
    next.required = [];
    const reasons = compareRevisions(base, next);
    expect(reasons.some((r) => r.includes("maximum"))).toBe(true);
    expect(reasons.some((r) => r.includes("minimum"))).toBe(true);
    expect(reasons.some((r) => r.includes("is newly required"))).toBe(true);
    expect(reasons.every((r) => r.startsWith("a reader on the old revision rejects it: "))).toBe(true);
  });

  it("rejects a wider enum, a wider type and a raised maxLength", () => {
    const enumBase = { type: "object", properties: { k: { type: "string", enum: ["a"] } }, required: ["k"] };
    expect(compareRevisions(enumBase, { ...enumBase, properties: { k: { type: "string", enum: ["a", "b"] } } })).not.toEqual([]);
    const typeBase = { type: "object", properties: { k: { type: "integer" } }, required: ["k"] };
    expect(compareRevisions(typeBase, { ...typeBase, properties: { k: { type: ["integer", "string"] } } })).not.toEqual([]);
    expect(compareRevisions(typeBase, { ...typeBase, properties: { k: { type: "number" } } })).not.toEqual([]);
    const lenBase = { type: "object", properties: { k: { type: "string", maxLength: 10 } }, required: ["k"] };
    expect(compareRevisions(lenBase, { ...lenBase, properties: { k: { type: "string", maxLength: 20 } } })).not.toEqual([]);
  });

  it("accepts an added optional property, also inside an array item", () => {
    const next = clone();
    (next.properties as Record<string, unknown>).extra = { type: "string" };
    (next.properties.tags.items.properties as Record<string, unknown>).more = { type: "integer" };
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

  it("rejects array items added or removed", () => {
    const loose = clone() as unknown as { properties: { tags: { items?: unknown } } };
    delete loose.properties.tags.items;
    expect(compareRevisions(base, loose)).toEqual(["a reader on the old revision rejects it: #/properties/tags/items: items added"]);
    expect(compareRevisions(loose, base)).toEqual(["#/properties/tags/items: items added"]);
  });

  it("reports each reason at one path, not only the first", () => {
    const next = clone() as unknown as { required: string[]; properties: Record<string, unknown> };
    next.properties.extra = { type: "string" };
    next.required = ["extra"];
    expect(compareRevisions(base, next)).toEqual(["#: extra is newly required", "a reader on the old revision rejects it: #: id is newly required"]);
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
