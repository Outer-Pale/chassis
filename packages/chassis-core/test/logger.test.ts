import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { createChassisLogger } from "../src/log/logger.js";

const NINE = ["time", "level", "msg", "service", "tenant", "trace_id", "span_id", "correlation_id", "event"];

function capture(secrets?: Record<string, string>) {
  const lines: string[] = [];
  const logger = createChassisLogger({ service: "svc", secrets, write: (l) => void lines.push(l) });
  return { lines, logger };
}

describe("chassis logger (REQ-3.8)", () => {
  it("writes one JSON object per line with the nine fixed fields", () => {
    const { lines, logger } = capture();
    logger.info({ event: "x.y" }, "hello");
    expect(lines).toHaveLength(1);
    const o = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(Object.keys(o).slice(0, 9)).toEqual(NINE);
    expect(o["service"]).toBe("svc");
    expect(o["event"]).toBe("x.y");
    expect(o["tenant"]).toBeNull();
  });

  it("a 40 KB field gives one line under 16 KB that still has all nine fields", () => {
    const { lines, logger } = capture();
    logger.info({ blob: "x".repeat(40 * 1024), other: "kept" }, "big");
    expect(lines).toHaveLength(1);
    expect(Buffer.byteLength(lines[0]!)).toBeLessThan(16384);
    const o = JSON.parse(lines[0]!) as Record<string, unknown>;
    for (const f of NINE) expect(o).toHaveProperty(f);
    expect(o["other"]).toBe("kept");
    expect(String(o["blob"])).toContain("truncated");
  });

  it("a 40 KB message is truncated too", () => {
    const { lines, logger } = capture();
    logger.info("m".repeat(40 * 1024));
    expect(Buffer.byteLength(lines[0]!)).toBeLessThan(16384);
    for (const f of NINE) expect(JSON.parse(lines[0]!)).toHaveProperty(f);
  });

  it("a declared secret's value appears in no line (removed, not masked)", () => {
    const { lines, logger } = capture({ "db-password": "hunter2-value", token: "tok-123456" });
    logger.info({ "db-password": "anything", nested: { token: "z" }, note: "uses hunter2-value inside" }, "pw is hunter2-value");
    logger.info({ ok: "fine" }, "tok-123456");
    const all = lines.join("");
    expect(all).not.toContain("hunter2-value");
    expect(all).not.toContain("tok-123456");
    expect(all).not.toContain("db-password");
    expect(all).not.toContain("***");
    expect(all).toContain("fine");
  });

  it("with the OTLP endpoint unreachable, a report is still on stdout", () => {
    const fixture = new URL("./fixtures/throw.ts", import.meta.url).pathname;
    const register = new URL("../dist/telemetry/register.js", import.meta.url).pathname;
    const started = Date.now();
    const r = spawnSync("node", ["--import", register, fixture], {
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9", OTEL_SERVICE_NAME: "fixture" },
    });
    const lines = r.stdout.split("\n").filter((l) => l.trim().startsWith("{"));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)["event"]).toBe("chassis.exception.uncaught");
    expect(r.status).not.toBe(0);
    expect(r.status).not.toBeNull();
    expect(Date.now() - started).toBeLessThan(8000);
  });
});
