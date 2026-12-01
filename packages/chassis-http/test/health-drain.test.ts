import { spawn } from "node:child_process";
import { createServer, get } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";

const main = new URL("./fixtures/slow-svc.ts", import.meta.url).pathname;

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

/** One request on its own connection. Resolves with the status code, or 0 if the connection failed. */
const status = (port: number, path: string) =>
  new Promise<number>((resolve) => {
    get({ host: "127.0.0.1", port, path, agent: false }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    }).on("error", () => resolve(0));
  });

describe("drain with a real route (REQ-3.11, REQ-3.13)", () => {
  it(
    "a slow request in flight at SIGTERM finishes with 200; /readyz goes 503, /livez stays 200; exit 0 before 20 s",
    async () => {
      const port = await freePort();
      const child = spawn("node", [main], { env: { ...process.env, FIXTURE_PORT: String(port), FIXTURE_SLOW_MS: "10000" } });
      let out = "";
      const ready = new Promise<void>((resolve) =>
        child.stdout.on("data", (d: Buffer) => {
          out += d.toString();
          if (out.includes("fixture.ready")) resolve();
        }),
      );
      const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
      await ready;

      expect(await status(port, "/readyz")).toBe(200);
      expect(await status(port, "/livez")).toBe(200);

      const slow = status(port, "/v1/slow");
      await new Promise((r) => setTimeout(r, 500));
      const sent = Date.now();
      child.kill("SIGTERM");

      let readyz = 200;
      for (let i = 0; i < 20 && readyz !== 503; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        readyz = await status(port, "/readyz");
      }
      expect(readyz).toBe(503);
      expect(await status(port, "/livez")).toBe(200);
      expect(await status(port, "/v1/slow")).toBe(503);

      expect(await slow).toBe(200);
      const code = await exited;
      const ms = Date.now() - sent;
      expect(out).toContain("fixture.slow.done");
      expect(code).toBe(0);
      expect(ms).toBeLessThan(20_000);
    },
    30_000,
  );
});
