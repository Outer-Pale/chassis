import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PLATFORM_INDEX_PATH, readPlatformIndex } from "@outer-pale/chassis-core";

const fixture = new URL("./fixtures/svc/events.ts", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "platform-index-"));
const good = { tenants: ["acme"], senders: { sample: ["sample-peer"] }, ownedTypes: {} };

function run(topic: string, extra: Record<string, string> = {}) {
  const env = { ...process.env, EVENTS_TOPIC: topic, ...extra };
  delete env["PLATFORM__INDEX"];
  Object.assign(env, extra);
  const r = spawnSync("node", [fixture], { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", env });
  return { r, out: JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}") as Record<string, unknown> };
}

describe("readPlatformIndex (D-23)", () => {
  it("reads a valid file", () => {
    const path = join(dir, "good.json");
    writeFileSync(path, JSON.stringify(good));
    expect(readPlatformIndex({ path })).toEqual(good);
  });

  it("a malformed file throws naming the path", () => {
    const path = join(dir, "bad.json");
    writeFileSync(path, JSON.stringify({ tenants: "acme" }));
    expect(() => readPlatformIndex({ path })).toThrow(path);
  });

  it("an unreadable file throws naming the path", () => {
    const path = join(dir, "missing.json");
    expect(() => readPlatformIndex({ path })).toThrow(path);
  });

  it("defaults to /etc/chassis/platform/index.json", () => {
    expect(PLATFORM_INDEX_PATH).toBe("/etc/chassis/platform/index.json");
  });
});

describe("service start-up and the platform index (P-13)", () => {
  it("refuses-start-without-index", () => {
    const { r, out } = run("cmd.sample");
    expect(r.status).toBe(3);
    expect(out["started"]).toBe(false);
    expect(String(out["error"])).toContain("/etc/chassis/platform/index.json");
    expect(String(out["error"])).toContain("P-13");
  });

  it("a service with only event subscriptions starts without the file", () => {
    const { r, out } = run("sample.example");
    expect(r.status).toBe(0);
    expect(out).toEqual({ started: true, index: null });
  });

  it("PLATFORM__INDEX changes the path, and a command subscriber then starts", () => {
    const path = join(dir, "env.json");
    writeFileSync(path, JSON.stringify(good));
    const { r, out } = run("cmd.sample", { PLATFORM__INDEX: path });
    expect(r.status).toBe(0);
    expect(out).toEqual({ started: true, index: good });
  });
});
