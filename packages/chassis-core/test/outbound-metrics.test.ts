import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { metrics } from "@opentelemetry/api";
import type { Attributes, MeterProvider } from "@opentelemetry/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOutbound } from "../src/index.js";
import { CLIENT_REQUEST_DURATION } from "../src/outbound/client.js";
import { TARGET_DEFAULTS } from "../src/outbound/config.js";

// M25 (ADR 0018): rate, errors and duration for requests out, as for requests in.

const records: { name: string; value: number; attributes: Attributes }[] = [];
const units: Record<string, string | undefined> = {};
metrics.setGlobalMeterProvider({
  getMeter: () => ({
    createHistogram: (name: string, opts?: { unit?: string }) => {
      units[name] = opts?.unit;
      return { record: (value: number, attributes: Attributes = {}) => void records.push({ name, value, attributes }) };
    },
    createObservableGauge: () => ({ addCallback: () => {}, removeCallback: () => {} }),
  }),
} as unknown as MeterProvider);

let server: Server;
let url: string;
beforeAll(async () => {
  server = createServer((req, res) => void res.writeHead(req.url === "/down" ? 503 : req.url === "/gone" ? 404 : 200).end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("http.client.request.duration", () => {
  it("records each call once in seconds, with the method, target and status, and the error class on failure", async () => {
    const noRetries = { ...TARGET_DEFAULTS, retries: 0 };
    const outbound = createOutbound({ targets: { peer: { url } }, settings: { default: noRetries, openfga: noRetries, permissions: noRetries, edgeAuth: noRetries }, report: () => {} });
    try {
      await outbound.request("peer", { method: "GET", path: "/ok", remainingMs: 1500 });
      await outbound.request("peer", { method: "GET", path: "/gone", remainingMs: 1500 });
      await expect(outbound.request("peer", { method: "GET", path: "/down", remainingMs: 1500 })).rejects.toThrow();
      await expect(outbound.request("nobody", { method: "GET", path: "/", remainingMs: 1500 })).rejects.toThrow(/unknown outbound target/);
    } finally {
      await outbound.close();
    }
    expect(units[CLIENT_REQUEST_DURATION]).toBe("s");
    const mine = records.filter((r) => r.name === CLIENT_REQUEST_DURATION);
    expect(mine.map((r) => r.attributes)).toEqual([
      { "http.request.method": "GET", "server.address": "peer", "http.response.status_code": 200 },
      { "http.request.method": "GET", "server.address": "peer", "http.response.status_code": 404, "error.type": "404" },
      { "http.request.method": "GET", "server.address": "peer", "http.response.status_code": 503, "error.type": "UpstreamError" },
      { "http.request.method": "GET", "server.address": "nobody", "error.type": "Error" },
    ]);
    for (const r of mine) expect(r.value).toBeGreaterThanOrEqual(0);
    expect(mine[0]!.value).toBeLessThan(1.5);
  });
});
