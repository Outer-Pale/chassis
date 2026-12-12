import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OutboundUnavailable, UpstreamError, createOutbound } from "../src/index.js";
import type { BreakerReport, Outbound, OutboundSettingsType } from "../src/index.js";
import { TARGET_DEFAULTS } from "../src/outbound/config.js";

/** The breaker cases count single calls, so retries are off here; outbound-retry covers them. */
const noRetries = { ...TARGET_DEFAULTS, retries: 0 };
const settings: OutboundSettingsType = { default: noRetries, openfga: noRetries, permissions: noRetries, edgeAuth: noRetries };

interface Rig {
  outbound: Outbound;
  reports: BreakerReport[];
  hits: () => number;
  status: { value: number };
  call: (target?: string) => Promise<number>;
}

const servers: Server[] = [];
const outbounds: Outbound[] = [];

async function startServer(status: { value: number }, counter: { n: number }): Promise<string> {
  const server = createServer((_req, res) => {
    counter.n += 1;
    res.writeHead(status.value).end("x");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function rig(): Promise<Rig & { other: { status: { value: number }; counter: { n: number } } }> {
  const status = { value: 200 };
  const counter = { n: 0 };
  const other = { status: { value: 200 }, counter: { n: 0 } };
  const reports: BreakerReport[] = [];
  const outbound = createOutbound({
    targets: { a: { url: await startServer(status, counter) }, b: { url: await startServer(other.status, other.counter) } },
    settings,
    report: (r) => reports.push(r),
  });
  outbounds.push(outbound);
  return {
    outbound,
    reports,
    hits: () => counter.n,
    status,
    other,
    call: async (target = "a") => (await outbound.request(target, { method: "GET", path: "/", remainingMs: 5_000 })).status,
  };
}

/** One call; the status a failure gives is 503. Resolves to "up" for a response, or the error's class name. */
async function attempt(r: Rig, code: number, target = "a"): Promise<string> {
  r.status.value = code;
  try {
    return String(await r.call(target));
  } catch (e) {
    return (e as Error).constructor.name;
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(outbounds.splice(0).map((o) => o.close()));
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

describe("outbound-breaker (finding S-1)", () => {
  it("breaker-19-fail-closed: 19 failing calls leave it closed, call 20 reaches the server", async () => {
    const r = await rig();
    for (let i = 0; i < 19; i++) expect(await attempt(r, 503)).toBe("UpstreamError");
    expect(r.hits()).toBe(19);
    expect(await attempt(r, 200)).toBe("200");
    expect(r.hits()).toBe(20);
    expect(r.reports).toEqual([]);
  });

  it("breaker-9-of-20-closed: 9 failures in 20 calls leave it closed", async () => {
    const r = await rig();
    for (let i = 0; i < 11; i++) await attempt(r, 200);
    for (let i = 0; i < 9; i++) expect(await attempt(r, 503)).toBe("UpstreamError");
    expect(r.hits()).toBe(20);
    expect(await attempt(r, 200)).toBe("200");
    expect(r.hits()).toBe(21);
    expect(r.reports).toEqual([]);
  });

  it("breaker-10-of-20-open: exactly half failing opens it (Harry, 12 Dec 2026)", async () => {
    const r = await rig();
    for (let i = 0; i < 10; i++) await attempt(r, 200);
    for (let i = 0; i < 10; i++) expect(await attempt(r, 503)).toBe("UpstreamError");
    expect(await attempt(r, 200)).toBe("OutboundUnavailable");
    expect(r.hits()).toBe(20);
  });

  it("breaker-window-by-time: calls older than 10 s no longer count, however quiet the target was", async () => {
    const r = await rig();
    for (let i = 0; i < 15; i++) await attempt(r, 503);
    vi.setSystemTime(Date.now() + 11_000);
    for (let i = 0; i < 12; i++) await attempt(r, 200);
    for (let i = 0; i < 8; i++) expect(await attempt(r, 503)).toBe("UpstreamError");
    // 8 of the last 20: closed. With the 15 old failures still counted it would be 23 of 35.
    expect(await attempt(r, 200)).toBe("200");
    expect(r.reports).toEqual([]);
  });

  it("breaker-11-of-20-open: 11 failures in 20 calls open it and call 21 makes no network call", async () => {
    const r = await rig();
    for (let i = 0; i < 9; i++) await attempt(r, 200);
    for (let i = 0; i < 11; i++) expect(await attempt(r, 503)).toBe("UpstreamError");
    expect(r.hits()).toBe(20);
    expect(await attempt(r, 200)).toBe("OutboundUnavailable");
    expect(r.hits()).toBe(20);
  });

  it("breaker-half-open-one-probe: 5 s after opening exactly one probe call reaches the server", async () => {
    const r = await rig();
    for (let i = 0; i < 20; i++) await attempt(r, 503);
    expect(await attempt(r, 200)).toBe("OutboundUnavailable");
    vi.setSystemTime(Date.now() + 4_900);
    expect(await attempt(r, 200)).toBe("OutboundUnavailable");
    expect(r.hits()).toBe(20);

    vi.setSystemTime(Date.now() + 200);
    expect(await attempt(r, 503)).toBe("UpstreamError");
    expect(r.hits()).toBe(21);
    // the failed probe reopens it: nothing else gets through
    expect(await attempt(r, 200)).toBe("OutboundUnavailable");
    expect(r.hits()).toBe(21);

    vi.setSystemTime(Date.now() + 5_100);
    expect(await attempt(r, 200)).toBe("200");
    expect(r.hits()).toBe(22);
    expect(await attempt(r, 200)).toBe("200");
  });

  it("breaker-4xx-not-counted: 30 calls answering 403 never open it", async () => {
    const r = await rig();
    for (let i = 0; i < 30; i++) expect(await attempt(r, 403)).toBe("403");
    expect(r.hits()).toBe(30);
    expect(r.reports).toEqual([]);
  });

  it("counts network errors and 502, 503, 504", async () => {
    const r = await rig();
    for (const code of [502, 503, 504]) expect(await attempt(r, code)).toBe("UpstreamError");
    const dead = createOutbound({ targets: { gone: { url: "http://127.0.0.1:1" } }, settings, report: () => {} });
    outbounds.push(dead);
    await expect(dead.request("gone", { method: "GET", path: "/", remainingMs: 1_000 })).rejects.toBeInstanceOf(UpstreamError);
  });

  it("breaker-report-once: with the breaker open, 10 calls give 10 OutboundUnavailable and one report", async () => {
    const r = await rig();
    for (let i = 0; i < 20; i++) await attempt(r, 503);
    for (let i = 0; i < 10; i++) {
      await expect(r.call()).rejects.toBeInstanceOf(OutboundUnavailable);
    }
    expect(r.reports).toEqual([{ target: "a", event: "chassis.outbound.breaker_open" }]);
    const err = await r.call().catch((e: unknown) => e as OutboundUnavailable);
    expect((err as OutboundUnavailable).retryable).toBe(true);
  });

  it("breaker-threshold-1-and-no-minimum: a threshold of 1 opens only when every call fails, and minimumRps 0 needs one call", async () => {
    const counter = { n: 0 };
    const status = { value: 503 };
    const edge = { ...noRetries, breaker: { ...noRetries.breaker, threshold: 1, minimumRps: 0 } };
    const outbound = createOutbound({
      targets: { a: { url: await startServer(status, counter) } },
      settings: { default: edge, openfga: edge, permissions: edge, edgeAuth: edge },
      report: () => {},
    });
    outbounds.push(outbound);
    const call = () => outbound.request("a", { method: "GET", path: "/", remainingMs: 5_000 }).then((r) => String(r.status), (e: Error) => e.constructor.name);
    status.value = 200;
    expect(await call()).toBe("200");
    status.value = 503;
    expect(await call()).toBe("UpstreamError");
    // 1 of 2 failed: below a threshold of 1, so still closed.
    status.value = 200;
    expect(await call()).toBe("200");
    vi.setSystemTime(Date.now() + 11_000);
    status.value = 503;
    expect(await call()).toBe("UpstreamError");
    // The window now holds that one failed call alone: every call failed, so it is open.
    expect(await call()).toBe("OutboundUnavailable");
    expect(counter.n).toBe(4);
  });

  it("breaker-threshold-exact-share: 7 failures of 100 open a 0.07 threshold (0.07 * 100 is not exactly 7 in floating point)", async () => {
    const counter = { n: 0 };
    const status = { value: 200 };
    const edge = { ...noRetries, breaker: { ...noRetries.breaker, threshold: 0.07, minimumRps: 10 } };
    const outbound = createOutbound({
      targets: { a: { url: await startServer(status, counter) } },
      settings: { default: edge, openfga: edge, permissions: edge, edgeAuth: edge },
      report: () => {},
    });
    outbounds.push(outbound);
    const call = () => outbound.request("a", { method: "GET", path: "/", remainingMs: 5_000 }).then((r) => String(r.status), (e: Error) => e.constructor.name);
    for (let i = 0; i < 93; i++) expect(await call()).toBe("200");
    status.value = 503;
    for (let i = 0; i < 7; i++) expect(await call()).toBe("UpstreamError");
    expect(await call()).toBe("OutboundUnavailable");
    expect(counter.n).toBe(100);
  });

  it("breaker-per-target: an open breaker on target a does not affect target b", async () => {
    const r = await rig();
    for (let i = 0; i < 20; i++) await attempt(r, 503);
    expect(await attempt(r, 200)).toBe("OutboundUnavailable");
    expect(await attempt(r, 200, "b")).toBe("200");
    expect(r.other.counter.n).toBe(1);
  });
});
