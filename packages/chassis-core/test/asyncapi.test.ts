import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Parser } from "@asyncapi/parser";
import { parse } from "yaml";
import { beforeAll, describe, expect, it } from "vitest";

const bin = new URL("../bin/chassis.js", import.meta.url).pathname;
const events = new URL("./fixtures/events-service/main.ts", import.meta.url).pathname;

let text = "";
beforeAll(() => {
  const out = mkdtempSync(join(tmpdir(), "chassis-asyncapi-"));
  const r = spawnSync("node", [bin, "declarations", "export", "--service", events, "--out", out], { encoding: "utf8" });
  expect(r.status, r.stdout + r.stderr).toBe(0);
  text = readFileSync(join(out, "sample", "asyncapi.yaml"), "utf8");
});

describe("asyncapi.yaml (E7-S-5, C0012 S-2)", () => {
  it("asyncapi: parses clean", async () => {
    const { document, diagnostics } = await new Parser().parse(text);
    expect(diagnostics.filter((d) => d.severity === 0)).toEqual([]);
    expect(document).toBeDefined();
  });

  it("asyncapi: channels", () => {
    const doc = parse(text) as {
      channels: Record<string, { address: string; messages: Record<string, { payload?: { required: string[] } }> }>;
      operations: Record<string, { action: string; channel: { $ref: string } }>;
    };
    expect(Object.keys(doc.channels).sort()).toEqual(["audit.sample", "cmd.sample", "ev.sample.example", "peer.thing", "sample.example"].sort());
    expect(Object.keys(doc.channels["ev.sample.example"]!.messages)).toEqual(["sample.example.created.v1"]);
    expect(doc.channels["ev.sample.example"]!.messages["sample.example.created.v1"]!.payload!.required).toEqual(["id", "name"]);
    expect(Object.keys(doc.channels["audit.sample"]!.messages)).toEqual(["sample.audit.refused.v1"]);
    expect(Object.keys(doc.channels["cmd.sample"]!.messages)).toEqual(["sample.sink.ping.v1"]);
    expect(doc.operations["publish.example"]).toEqual({ action: "send", channel: { $ref: "#/channels/ev.sample.example" } });
    expect(doc.operations["publish.audit"]!.action).toBe("send");
    expect(doc.operations["receive.commands"]!.action).toBe("receive");
    for (const sub of ["sample.main", "sample.cmd", "sample.peer"]) {
      expect(doc.operations[`subscribe.${sub}`]!.action).toBe("receive");
    }
  });

  it("asyncapi: stable", () => {
    const doc = parse(text) as { asyncapi: string; info: { version: string } };
    expect(doc.asyncapi).toBe("3.1.0");
    expect(doc.info.version).toBe("1.0.0");
    expect(text.endsWith("\n")).toBe(true);
    const out = mkdtempSync(join(tmpdir(), "chassis-asyncapi-"));
    spawnSync("node", [bin, "declarations", "export", "--service", events, "--out", out], { encoding: "utf8" });
    expect(readFileSync(join(out, "sample", "asyncapi.yaml"), "utf8")).toBe(text);
  });

  it("a service without events writes no asyncapi.yaml", () => {
    const main = new URL("./fixtures/svc/main.ts", import.meta.url).pathname;
    const out = mkdtempSync(join(tmpdir(), "chassis-asyncapi-"));
    spawnSync("node", [bin, "declarations", "export", "--service", main, "--out", out], { encoding: "utf8" });
    expect(() => readFileSync(join(out, "sample", "asyncapi.yaml"))).toThrow();
  });
});
