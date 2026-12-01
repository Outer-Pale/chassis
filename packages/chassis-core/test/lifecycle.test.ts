import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createLifecycle, DRAIN_DEADLINE_MS } from "@outer-pale/chassis-core";

const main = new URL("./fixtures/svc/main.ts", import.meta.url).pathname;
const health = new URL("../bin/health.js", import.meta.url).pathname;

/** Starts the fixture, waits until it logs ready, sends SIGTERM and waits for exit. */
function drainFixture(env: Record<string, string>) {
  return new Promise<{ code: number | null; lines: string[]; ms: number }>((resolve, reject) => {
    const child = spawn("node", [main], { env: { ...process.env, ...env } });
    let out = "";
    let sent = 0;
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
      if (sent === 0 && out.includes("fixture.ready")) {
        sent = Date.now();
        child.kill("SIGTERM");
      }
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      resolve({ code, lines: out.split("\n").filter(Boolean), ms: Date.now() - sent }),
    );
  });
}

describe("drain on SIGTERM (REQ-3.13)", () => {
  it.concurrent(
    "10 s of registered work finishes, is logged, and the process exits 0 under 20 s",
    async () => {
      const r = await drainFixture({ FIXTURE_WORK_MS: "10000" });
      const events = r.lines.map((l) => (JSON.parse(l) as { event?: string }).event);
      expect(events).toContain("fixture.work.done");
      expect(events.indexOf("chassis.drain.started")).toBeLessThan(events.indexOf("fixture.work.done"));
      expect(events.indexOf("fixture.work.done")).toBeLessThan(events.indexOf("chassis.drain.complete"));
      expect(r.code).toBe(0);
      expect(r.ms).toBeGreaterThanOrEqual(10_000);
      expect(r.ms).toBeLessThan(20_000);
    },
    30_000,
  );

  it.concurrent(
    "work that never finishes exits non-zero at the 20 s deadline",
    async () => {
      expect(DRAIN_DEADLINE_MS).toBe(20_000);
      const r = await drainFixture({ FIXTURE_NEVER: "1" });
      expect(r.code).toBe(1);
      expect(r.ms).toBeGreaterThanOrEqual(19_900);
      expect(r.ms).toBeLessThan(23_000);
      expect(r.lines.map((l) => (JSON.parse(l) as { event?: string }).event)).toContain("chassis.drain.deadline");
    },
    40_000,
  );
});

describe("bin/health.js (REQ-3.12)", () => {
  const run = (port: number) =>
    spawnSync("node", [health], { env: { ...process.env, PORT: String(port) }, timeout: 5000 });

  it("exits 0 on 200 and non-zero on 503 and on connection refused, within 3 s", async () => {
    let status = 200;
    const server = createServer((req, res) => {
      res.statusCode = req.url === "/readyz" ? status : 404;
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;

    // spawnSync would block the server's event loop, so run the child asynchronously.
    const exec = () =>
      new Promise<{ code: number | null; ms: number }>((resolve) => {
        const t = Date.now();
        spawn("node", [health], { env: { ...process.env, PORT: String(port) } }).on("exit", (code) =>
          resolve({ code, ms: Date.now() - t }),
        );
      });

    const ok = await exec();
    status = 503;
    const draining = await exec();
    await new Promise<void>((r) => server.close(() => r()));
    const refused = run(port);

    expect(ok.code).toBe(0);
    expect(draining.code).not.toBe(0);
    expect(draining.code).not.toBeNull();
    expect(refused.status).not.toBe(0);
    expect(refused.status).not.toBeNull();
    for (const ms of [ok.ms, draining.ms]) expect(ms).toBeLessThan(3000);
  });
});

describe("readiness checks", () => {
  it("are kept in registration order on a lifecycle of their own", async () => {
    const a = createLifecycle();
    const b = createLifecycle();
    a.addReadinessCheck("one", async () => true);
    a.addReadinessCheck("two", async () => "why");
    expect(a.readinessChecks().map((c) => c.name)).toEqual(["one", "two"]);
    expect(await a.readinessChecks()[1]?.check()).toBe("why");
    expect(b.readinessChecks()).toEqual([]);
  });
  it("records whether a check is informational (default no)", () => {
    const l = createLifecycle();
    l.addReadinessCheck("normal", async () => true);
    l.addReadinessCheck("kafka", async () => "down", { informational: true });
    expect(l.readinessChecks().map((c) => [c.name, c.informational])).toEqual([
      ["normal", false],
      ["kafka", true],
    ]);
  });
});
