import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const fixture = new URL("./fixtures/throw.ts", import.meta.url).pathname;

function run(arg?: string) {
  const started = Date.now();
  const r = spawnSync("node", [fixture, ...(arg ? [arg] : [])], { encoding: "utf8", timeout: 10_000 });
  const lines = r.stdout.split("\n").filter((l) => l.trim() !== "");
  return { r, lines, ms: Date.now() - started };
}

describe("exception reporter (REQ-3.15)", () => {
  it("an uncaught error gives one report line and a non-zero exit within 2000 ms", () => {
    const { r, lines, ms } = run();
    expect(lines.length).toBe(1);
    const report = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(report["level"]).toBe("error");
    expect(report["service"]).toBe("fixture");
    expect(report["event"]).toBe("chassis.exception.uncaught");
    expect(report["context_kind"]).toBe("system");
    expect(report["exception.type"]).toBe("Error");
    expect(report["exception.message"]).toBe("fixture failure");
    expect(String(report["exception.stacktrace"])).toContain("throw.ts");
    expect(report["fingerprint"]).toMatch(/^[0-9a-f]{16}$/);
    for (const f of ["time", "tenant", "trace_id", "span_id", "correlation_id"]) {
      expect(report).toHaveProperty(f);
    }
    expect(r.status).not.toBe(0);
    expect(r.status).not.toBeNull();
    expect(ms).toBeLessThan(2000 + 1500); // exit within 2 s of the report; allow node start-up
  });

  it("an unhandled rejection gives one report line and a non-zero exit", () => {
    const { r, lines } = run("reject");
    expect(lines.length).toBe(1);
    expect(JSON.parse(lines[0]!)["event"]).toBe("chassis.exception.unhandled_rejection");
    expect(r.status).not.toBe(0);
    expect(r.status).not.toBeNull();
  });
});
