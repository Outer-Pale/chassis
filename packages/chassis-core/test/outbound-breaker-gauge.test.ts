import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { metrics } from "@opentelemetry/api";
import type { MeterProvider, ObservableResult } from "@opentelemetry/api";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BREAKER_STATE_GAUGE, createOutbound } from "../src/index.js";
import type { Outbound, OutboundSettingsType } from "../src/index.js";
import { TARGET_DEFAULTS } from "../src/outbound/config.js";

// 06-02 (OUT-330, OPS-02): the S-1 breaker reports its state per target as a gauge, 0 closed, 1 open, 2 half-open.

const noRetries = { ...TARGET_DEFAULTS, retries: 0 };
const settings: OutboundSettingsType = { default: noRetries, openfga: noRetries, permissions: noRetries, edgeAuth: noRetries };

type Callback = (result: ObservableResult) => void;
const gauges = new Map<string, { unit?: string; callbacks: Callback[] }>();

/** One collection: every callback of the gauge, as target → value. */
function read(): Record<string, number> {
  const seen: Record<string, number> = {};
  for (const cb of gauges.get(BREAKER_STATE_GAUGE)?.callbacks ?? []) cb({ observe: (v, a) => void (seen[String(a?.["target"])] = v) } as ObservableResult);
  return seen;
}

const servers: Server[] = [];
let outbound: Outbound | undefined;
const status = { value: 200 };

beforeAll(() => {
  const provider = {
    getMeter: () => ({
      createObservableGauge: (name: string, opts?: { unit?: string }) => {
        const g = gauges.get(name) ?? { unit: opts?.unit, callbacks: [] };
        gauges.set(name, g);
        return {
          addCallback: (cb: Callback) => void g.callbacks.push(cb),
          removeCallback: (cb: Callback) => void g.callbacks.splice(g.callbacks.indexOf(cb), 1),
        };
      },
      // The client also records http.client.request.duration (M25); this test reads only the gauge.
      createHistogram: () => ({ record: () => {} }),
    }),
  };
  metrics.setGlobalMeterProvider(provider as unknown as MeterProvider);
});
afterAll(() => metrics.disable());

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const server = createServer((_req, res) => res.writeHead(status.value).end("x"));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  outbound = createOutbound({ targets: { permissions: { url }, openfga: { url } }, settings, report: () => {} });
});
afterEach(async () => {
  vi.useRealTimers();
  await outbound?.close();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

async function call(target = "permissions"): Promise<void> {
  await outbound!.request(target, { method: "GET", path: "/", remainingMs: 5_000 }).catch(() => undefined);
}

describe("breaker state gauge (06-02)", () => {
  it("reads closed for every target, open after 20 failing calls, half-open once 5 s pass, closed after a good probe", async () => {
    expect(gauges.get(BREAKER_STATE_GAUGE)?.unit).toBe("{state}");
    expect(read()).toEqual({ permissions: 0, openfga: 0 });

    status.value = 503;
    for (let i = 0; i < 20; i++) await call();
    expect(read()).toEqual({ permissions: 1, openfga: 0 });

    vi.setSystemTime(Date.now() + 4_900);
    expect(read().permissions).toBe(1);
    vi.setSystemTime(Date.now() + 200);
    expect(read().permissions).toBe(2);

    status.value = 200;
    await call();
    expect(read().permissions).toBe(0);
  });

  it("a failed probe reads open again", async () => {
    status.value = 503;
    for (let i = 0; i < 20; i++) await call();
    vi.setSystemTime(Date.now() + 5_100);
    expect(read().permissions).toBe(2);
    await call();
    expect(read().permissions).toBe(1);
  });

  it("close() stops observing the client's targets", async () => {
    expect(Object.keys(read()).sort()).toEqual(["openfga", "permissions"]);
    await outbound!.close();
    outbound = undefined;
    expect(read()).toEqual({});
  });
});
