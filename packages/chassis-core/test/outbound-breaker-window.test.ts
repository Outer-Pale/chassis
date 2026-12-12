import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOutbound } from "../src/index.js";
import type { Outbound, OutboundSettingsType, TargetSettingsType } from "../src/index.js";
import { TARGET_DEFAULTS } from "../src/outbound/config.js";

const servers: Server[] = [];
const outbounds: Outbound[] = [];

/** A target whose status can be changed, an outbound client over it, and a call that names what happened. */
async function target(t: TargetSettingsType): Promise<{ status: { value: number }; hits: () => number; call: () => Promise<string> }> {
  const status = { value: 200 };
  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    res.writeHead(status.value).end("x");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const settings: OutboundSettingsType = { default: t, openfga: t, permissions: t, edgeAuth: t };
  const outbound = createOutbound({
    targets: { a: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } },
    settings,
    report: () => {},
  });
  outbounds.push(outbound);
  return {
    status,
    hits: () => hits,
    call: () =>
      outbound.request("a", { method: "GET", path: "/", remainingMs: 5_000 }).then(
        (r) => String(r.status),
        (e: Error) => e.constructor.name,
      ),
  };
}

const noRetries: TargetSettingsType = { ...TARGET_DEFAULTS, retries: 0 };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(outbounds.splice(0).map((o) => o.close()));
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

describe("outbound-breaker S1Window (jit)", () => {
  it("half-open-success-resets-window: after a successful probe the old failures no longer count", async () => {
    const t = await target(noRetries);
    t.status.value = 503;
    for (let i = 0; i < 20; i++) expect(await t.call()).toBe("UpstreamError");
    expect(await t.call()).toBe("OutboundUnavailable");
    vi.setSystemTime(Date.now() + 5_100);
    t.status.value = 200;
    expect(await t.call()).toBe("200"); // the probe closes it
    // The 20 failures are only 5.1 s old, still inside the 10 s window, but the probe reset the window:
    // 9 failures and the probe are below the 20-call minimum, so it stays closed.
    t.status.value = 503;
    for (let i = 0; i < 9; i++) expect(await t.call()).toBe("UpstreamError");
    t.status.value = 200;
    expect(await t.call()).toBe("200");
    expect(t.hits()).toBe(31);
  });

  it("window-and-minimum-follow-settings: windowMs 2000 and minimumRps 2 need 4 calls in the last 2 s", async () => {
    const t = await target({ ...noRetries, breaker: { ...noRetries.breaker, windowMs: 2_000, minimumRps: 2 } });
    t.status.value = 503;
    // 3 failures: below the minimum of ceil(2 * 2000 / 1000) = 4 calls.
    for (let i = 0; i < 3; i++) expect(await t.call()).toBe("UpstreamError");
    t.status.value = 200;
    expect(await t.call()).toBe("200");
    // Those 4 calls drop out after 2 s, so 3 new failures are again below the minimum.
    vi.setSystemTime(Date.now() + 2_500);
    t.status.value = 503;
    for (let i = 0; i < 3; i++) expect(await t.call()).toBe("UpstreamError");
    t.status.value = 200;
    expect(await t.call()).toBe("200");
    // 1 success and 3 failures in the window, then a 4th failure: 4 of 5 is at least half, with 5 >= 4 calls.
    t.status.value = 503;
    expect(await t.call()).toBe("UpstreamError");
    expect(await t.call()).toBe("OutboundUnavailable");
    expect(t.hits()).toBe(9);
  });
});
