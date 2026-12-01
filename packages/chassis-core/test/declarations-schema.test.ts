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

  it("accepts database: { poolMax: 10 }", () => {
    expect(Value.Check(DeclarationsV1, { ...golden(), database: { poolMax: 10 } })).toBe(true);
  });

  it("accepts a document without database", () => {
    const d = golden();
    delete d.database;
    expect(Value.Check(DeclarationsV1, d)).toBe(true);
  });

  it("rejects an empty database", () => {
    expect(Value.Check(DeclarationsV1, { ...golden(), database: {} })).toBe(false);
  });

  it("rejects poolMax 0", () => {
    expect(Value.Check(DeclarationsV1, { ...golden(), database: { poolMax: 0 } })).toBe(false);
  });

  it("rejects an extra key inside database", () => {
    expect(Value.Check(DeclarationsV1, { ...golden(), database: { poolMax: 10, extra: 1 } })).toBe(false);
  });

  describe("events block (D-14, D-20)", () => {
    const events = () => ({
      schemaBase: "https://schemas.example.test/sample",
      aggregates: ["example"],
      types: [{ type: "sample.example.created.v1", aggregate: "example", kind: "state", major: 1, rev: 1 }],
      commands: [],
      audits: [],
      subscriptions: [{ subscriber: "sample.example", topic: "sample.example", mode: "inTransaction", types: [] }],
      commandTargets: [],
      acceptsCommandsFrom: [],
    });
    const withEvents = (e: unknown) => ({ ...golden(), events: e });

    it("accepts a full events block and keeps schemaVersion 1", () => {
      expect(Value.Check(DeclarationsV1, withEvents(events()))).toBe(true);
    });

    it("refuses a type without kind", () => {
      const e = events();
      delete (e.types[0] as Record<string, unknown>)["kind"];
      expect(Value.Check(DeclarationsV1, withEvents(e))).toBe(false);
    });

    it("refuses kind: event", () => {
      const e = events();
      e.types[0]!.kind = "event";
      expect(Value.Check(DeclarationsV1, withEvents(e))).toBe(false);
    });

    it("refuses an aggregate named audit (E7-W-10)", () => {
      const e = events();
      e.aggregates = ["audit"];
      expect(Value.Check(DeclarationsV1, withEvents(e))).toBe(false);
    });

    it("refuses an unknown key inside events", () => {
      expect(Value.Check(DeclarationsV1, withEvents({ ...events(), extra: 1 }))).toBe(false);
    });
  });
});
