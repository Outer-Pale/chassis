import Type from "typebox";
import { describe, expect, it } from "vitest";
import type { ChangeResult } from "@outer-pale/chassis-db";
import { defineEvent } from "../src/index.js";
import type { EventsTrx } from "../src/index.js";

const schema = Type.Object({ name: Type.String() });

// Never called: tsc checks these lines, and each @ts-expect-error fails the build if the forbidden call compiles.
function compileTimeChecks(trx: EventsTrx, result: ChangeResult): void {
  // @ts-expect-error kind is required
  defineEvent({ type: "sample.example.created.v1", aggregate: "example", major: 1, rev: 1, schema });
  // @ts-expect-error no topic argument (T-04-26)
  void trx.publish(result, "sample.example.created.v1", { name: "a" }, "ev.other.x");
  // @ts-expect-error no ce_* values from service code
  void trx.publish(result, "sample.example.created.v1", { name: "a" }, { ce_source: "other" });
  void trx.publish(result, "sample.example.created.v1", { name: "a" });
}

describe("types", () => {
  it("types: the forbidden calls do not compile (checked by tsc -p tsconfig.test.json)", () => {
    expect(typeof compileTimeChecks).toBe("function");
  });

  it("types: defineEvent refuses a type that does not match its aggregate or major at run time", () => {
    expect(() => defineEvent({ type: "sample.example.created.v1", aggregate: "other", kind: "state", major: 1, rev: 1, schema })).toThrow();
    expect(() => defineEvent({ type: "sample.example.created.v1", aggregate: "example", kind: "state", major: 2, rev: 1, schema })).toThrow();
    expect(() => defineEvent({ type: "sample.example.created.v1", aggregate: "example", kind: "state", major: 1, rev: 0, schema })).toThrow();
    expect(defineEvent({ type: "sample.example.created.v1", aggregate: "example", kind: "state", major: 1, rev: 1, schema }).problems({ name: 1 })).not.toEqual([]);
  });
});
