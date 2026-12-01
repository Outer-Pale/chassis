import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import Value from "typebox/value";
import { DeclarationsV1, renderDeclarationsSchema } from "../src/declarations/schema.js";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const golden = () => JSON.parse(read("./fixtures/declarations/sample.json"));

describe("declarations schema v1", () => {
  it("accepts the golden sample declarations", () => {
    expect(Value.Check(DeclarationsV1, golden())).toBe(true);
  });

  it("matches the committed JSON Schema file", () => {
    expect(read("../schema/declarations.v1.json")).toBe(renderDeclarationsSchema());
  });

  it("rejects schemaVersion 2", () => {
    expect(Value.Check(DeclarationsV1, { ...golden(), schemaVersion: 2 })).toBe(false);
  });

  it("rejects public: true", () => {
    const d = golden();
    d.http.routes[0].public = true;
    expect(Value.Check(DeclarationsV1, d)).toBe(false);
  });

  it("rejects timeoutMs 19000", () => {
    const d = golden();
    d.http.routes[0].timeoutMs = 19000;
    expect(Value.Check(DeclarationsV1, d)).toBe(false);
  });

  it("rejects an unknown key", () => {
    expect(Value.Check(DeclarationsV1, { ...golden(), extra: 1 })).toBe(false);
  });
});
