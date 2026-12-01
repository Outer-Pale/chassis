import { describe, expect, it } from "vitest";
import {
  auditTopic,
  auditType,
  ceDataschema,
  commandTopic,
  commandType,
  eventTopic,
  eventType,
  parseType,
} from "../src/identities.js";

describe("identities", () => {
  it("ce-type-format", () => {
    expect(eventType("sample", "example", "created", 1)).toBe("sample.example.created.v1");
    expect(commandType("sample-sink", "record", 1)).toBe("sample-sink.record.v1");
    expect(auditType("sample", "discard", 1)).toBe("sample.audit.discard.v1");
    expect(parseType("sample.example.created.v1")).toEqual({
      kind: "event", service: "sample", aggregate: "example", verb: "created", major: 1,
    });
    expect(parseType("sample-sink.record.v2")).toEqual({
      kind: "command", target: "sample-sink", command: "record", major: 2,
    });
    expect(parseType("sample.audit.discard.v1")).toEqual({
      kind: "audit", service: "sample", action: "discard", major: 1,
    });
    expect(parseType("sample.example.created")).toBeUndefined();
    expect(parseType("sample.example.created.v0")).toBeUndefined();
  });

  it("ce-type-refuses-bad-names", () => {
    expect(() => eventType("Sample", "example", "created", 1)).toThrow();
    expect(() => eventType("sample", "1example", "created", 1)).toThrow();
    expect(() => eventType("sample", "my_example", "created", 1)).toThrow();
    expect(() => eventType("sample", "audit", "created", 1)).toThrow();
    expect(() => eventType("sample", "example", "created", 0)).toThrow();
    expect(() => commandType("sample-sink", "Record", 1)).toThrow();
    expect(() => auditType("sample", "dis.card", 1)).toThrow();
  });

  it("dataschema-names-revision", () => {
    expect(
      ceDataschema("https://outer-pale.github.io/set-piece-project", "sample", "sample.example.created.v1", 3),
    ).toBe("https://outer-pale.github.io/set-piece-project/sample/sample.example.created.v1/3.json");
    expect(() =>
      ceDataschema("https://outer-pale.github.io/set-piece-project/", "sample", "sample.example.created.v1", 3),
    ).toThrow();
    expect(() => ceDataschema("not a url", "sample", "sample.example.created.v1", 3)).toThrow();
    expect(() => ceDataschema("https://x.example", "sample", "sample.example.created.v1", 0)).toThrow();
  });

  it("topic-is-set-by-chassis", () => {
    expect(eventTopic("sample", "example")).toBe("ev.sample.example");
    expect(auditTopic("sample")).toBe("audit.sample");
    expect(commandTopic("sample-sink")).toBe("cmd.sample-sink");
    expect(() => eventTopic("sample", "audit")).toThrow();
    expect(() => commandTopic("Bad")).toThrow();
  });
});
