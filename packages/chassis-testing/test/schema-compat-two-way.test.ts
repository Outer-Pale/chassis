import { describe, expect, it } from "vitest";
import { compareRevisions } from "../src/schema-compat.js";

// Skeleton review 03-09: compareRevisions checks both directions. Added optional properties stay compatible wherever
// they are; a relaxed constraint is breaking wherever it is.

const nullableObject = (props: Record<string, unknown>) => ({
  anyOf: [{ type: "object", properties: props, required: ["a"] }, { type: "null" }],
});

describe("compareRevisions, two-way", () => {
  it("accepts an optional property added inside a nested object and inside a nullable object (anyOf branch)", () => {
    const nestedOld = { type: "object", properties: { o: { type: "object", properties: { a: { type: "string" } }, required: ["a"] } }, required: ["o"] };
    const nestedNew = { type: "object", properties: { o: { type: "object", properties: { a: { type: "string" }, b: { type: "integer" } }, required: ["a"] } }, required: ["o"] };
    expect(compareRevisions(nestedOld, nestedNew)).toEqual([]);

    // TypeBox writes Type.Union([Type.Object(...), Type.Null()]) as anyOf: a nullable object is common in event payloads.
    const unionOld = { type: "object", properties: { u: nullableObject({ a: { type: "string" } }) }, required: [] };
    const unionNew = { type: "object", properties: { u: nullableObject({ a: { type: "string" }, b: { type: "integer" } }) }, required: [] };
    expect(compareRevisions(unionOld, unionNew)).toEqual([]);
  });

  it("rejects a relaxed constraint deep in the schema: in a nested object, an array item and an anyOf branch", () => {
    const deep = (max: number, values: string[]) => ({
      type: "object",
      properties: {
        o: { type: "object", properties: { s: { type: "string", maxLength: max } }, required: ["s"] },
        list: { type: "array", items: { type: "string", enum: values } },
        u: { anyOf: [{ type: "string", maxLength: max }, { type: "null" }] },
      },
      required: ["o"],
    });
    const base = deep(10, ["a"]);
    expect(compareRevisions(base, base)).toEqual([]);

    const nested = deep(10, ["a"]);
    nested.properties.o.properties.s.maxLength = 20;
    const r1 = compareRevisions(base, nested);
    expect(r1.length).toBeGreaterThan(0);
    expect(r1.every((r) => r.startsWith("a reader on the old revision rejects it: "))).toBe(true);
    expect(r1.some((r) => r.includes("#/properties/o/properties/s"))).toBe(true);

    const items = deep(10, ["a", "b"]);
    items.properties.o.properties.s.maxLength = 10;
    items.properties.u.anyOf[0] = { type: "string", maxLength: 10 };
    expect(compareRevisions(base, items).some((r) => r.includes("#/properties/list/items"))).toBe(true);

    const branch = deep(10, ["a"]);
    branch.properties.u.anyOf[0] = { type: "string", maxLength: 20 };
    expect(compareRevisions(base, branch)).not.toEqual([]);
  });
});
