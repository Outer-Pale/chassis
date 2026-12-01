import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { OutboundDeadline, createOutbound } from "../src/index.js";

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => (server === undefined ? resolve() : server.close(() => resolve())));
  server = undefined;
});

describe("outbound-client", () => {
  it("a call reaches the target and a spent budget makes none", async () => {
    const seen: Array<string | string[] | undefined> = [];
    server = createServer((req, res) => {
      seen.push(req.headers["x-chassis-budget-ms"]);
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const outbound = createOutbound({ targets: { peer: { url } }, report: () => {} });
    try {
      const res = await outbound.request("peer", { method: "GET", path: "/x", remainingMs: 1500 });
      expect(res.status).toBe(200);
      expect(res.body.toString()).toBe("ok");
      // The header is the budget left when the call is sent: a few ms below 1500 on a slow run, never above it.
      expect(seen.length).toBe(1);
      const sent = Number(seen[0]);
      expect(sent).toBeLessThanOrEqual(1500);
      expect(sent).toBeGreaterThanOrEqual(1490);

      await expect(outbound.request("peer", { method: "GET", path: "/x", remainingMs: 0 })).rejects.toBeInstanceOf(OutboundDeadline);
      await expect(outbound.request("peer", { method: "GET", path: "/x", remainingMs: -5 })).rejects.toBeInstanceOf(OutboundDeadline);
      expect(seen.length).toBe(1);
    } finally {
      await outbound.close();
    }
  });
});
