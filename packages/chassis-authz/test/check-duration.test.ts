import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { metrics } from "@opentelemetry/api";
import type { Attributes, MeterProvider } from "@opentelemetry/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOutbound } from "@outer-pale/chassis-core";
import type { OutboundSettingsType } from "@outer-pale/chassis-core";
import { CHECK_DURATION, openFgaHttp } from "../src/openfga-http.js";
import { KEY, MODEL, STORE } from "./rig.js";

// M25 (ADR 0018): permission check duration is a chassis metric.

const records: { name: string; value: number; attributes: Attributes }[] = [];
let unit: string | undefined;
metrics.setGlobalMeterProvider({
  getMeter: () => ({
    createHistogram: (name: string, opts?: { unit?: string }) => {
      if (name === CHECK_DURATION) unit = opts?.unit;
      return { record: (value: number, attributes: Attributes = {}) => void records.push({ name, value, attributes }) };
    },
    createObservableGauge: () => ({ addCallback: () => {}, removeCallback: () => {} }),
  }),
} as unknown as MeterProvider);

let server: Server;
let url: string;
beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const path = req.url ?? "";
      if (path.endsWith("/check")) return void res.writeHead(200, { "content-type": "application/json" }).end('{"allowed":true}');
      if (path.endsWith("/list-objects")) return void res.writeHead(200, { "content-type": "application/json" }).end('{"objects":["doc:1"]}');
      res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("chassis.authz.check.duration", () => {
  it("records each check, batch check and list in seconds, with the operation, and the Problem code on failure; writes are not checks", async () => {
    const target = { breaker: { threshold: 0.5, windowMs: 10_000, minimumRps: 100, halfOpenAfterMs: 5_000 }, bulkhead: 32, retries: 0 };
    const settings: OutboundSettingsType = { default: target, openfga: target, permissions: target, edgeAuth: target };
    const outbound = createOutbound({ targets: { openfga: { url } }, settings, report: () => {} });
    const fga = openFgaHttp({ outbound, storeId: STORE, modelId: MODEL, key: KEY });
    const tuple = { user: "user:p", relation: "can_read", object: "doc:1" };
    try {
      expect(await fga.check(tuple, "MINIMIZE_LATENCY", 1000)).toBe(true);
      expect(await fga.listObjects("user:p", "can_read", "doc", "MINIMIZE_LATENCY", 1000)).toEqual(["doc:1"]);
      await expect(fga.batchCheck([{ id: "a", tuple }], "MINIMIZE_LATENCY", 1000)).rejects.toThrow();
      await expect(fga.write({ writes: [tuple] }, 1000)).rejects.toThrow();
    } finally {
      await outbound.close();
    }
    expect(unit).toBe("s");
    const mine = records.filter((r) => r.name === CHECK_DURATION);
    expect(mine.map((r) => r.attributes)).toEqual([
      { "chassis.authz.operation": "check" },
      { "chassis.authz.operation": "list-objects" },
      { "chassis.authz.operation": "batch-check", "error.type": "authz-unavailable" },
    ]);
    for (const r of mine) expect(r.value).toBeGreaterThanOrEqual(0);
  });
});
