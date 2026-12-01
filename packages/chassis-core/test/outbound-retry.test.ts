import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { OutboundUnavailable, UpstreamError, createOutbound } from "../src/index.js";
import { RetryBudget, isRepeatable, jitterDelay } from "../src/outbound/retry.js";
import type { Outbound } from "../src/index.js";
import { TARGET_DEFAULTS } from "../src/outbound/config.js";

type Handler = (req: IncomingMessage, res: ServerResponse, n: number) => void;

let server: Server | undefined;
let outbound: Outbound | undefined;
const sleeps: number[] = [];

async function start(handler: Handler, settings?: Parameters<typeof createOutbound>[0]["settings"]) {
  const hits: Array<{ method: string; url: string; budget: string | string[] | undefined }> = [];
  server = createServer((req, res) => {
    hits.push({ method: req.method ?? "", url: req.url ?? "", budget: req.headers["x-chassis-budget-ms"] });
    handler(req, res, hits.length);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  outbound = createOutbound({
    targets: { peer: { url } },
    ...(settings === undefined ? {} : { settings }),
    report: () => {},
    clock: {
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      random: () => 0.5,
    },
  });
  return hits;
}

const status = (code: number, headers: Record<string, string> = {}) => (_: IncomingMessage, res: ServerResponse) =>
  void res.writeHead(code, headers).end("x");

afterEach(async () => {
  await outbound?.close();
  await new Promise<void>((resolve) => (server === undefined ? resolve() : server.closeAllConnections(), server?.close(() => resolve())));
  server = undefined;
  outbound = undefined;
  sleeps.length = 0;
});

const get = (path = "/x", remainingMs = 5000) => outbound!.request("peer", { method: "GET", path, remainingMs });

describe("outbound-retry", () => {
  it("retry-get-on-503: a GET answered 503 then 200 succeeds after one retry", async () => {
    const hits = await start((req, res, n) => status(n === 1 ? 503 : 200)(req, res));
    expect((await get()).status).toBe(200);
    expect(hits.length).toBe(2);
    expect(sleeps).toEqual([Math.floor(0.5 * 50)]);
  });

  it("retry-post-without-key-none: a POST without Idempotency-Key answered 503 is not retried", async () => {
    const hits = await start(status(503));
    await expect(outbound!.request("peer", { method: "POST", path: "/x", body: "{}", remainingMs: 5000 })).rejects.toBeInstanceOf(UpstreamError);
    expect(hits.length).toBe(1);
  });

  it("retry-post-with-key: a POST with Idempotency-Key answered 502 is retried", async () => {
    const hits = await start((req, res, n) => status(n === 1 ? 502 : 201)(req, res));
    const res = await outbound!.request("peer", {
      method: "POST",
      path: "/x",
      body: "{}",
      headers: { "Idempotency-Key": "k1" },
      remainingMs: 5000,
    });
    expect(res.status).toBe(201);
    expect(hits.length).toBe(2);
  });

  it("retry-429-needs-retry-after: 429 with Retry-After is retried, 429 without it is not", async () => {
    let hits = await start((req, res, n) => status(n === 1 ? 429 : 200, n === 1 ? { "retry-after": "1" } : {})(req, res));
    expect((await get()).status).toBe(200);
    expect(hits.length).toBe(2);
    expect(sleeps).toEqual([1000]);
    await outbound!.close();
    await new Promise<void>((resolve) => (server!.closeAllConnections(), server!.close(() => resolve())));
    sleeps.length = 0;

    hits = await start(status(429));
    expect((await get()).status).toBe(429);
    expect(hits.length).toBe(1);
  });

  it("retry-not-retryable-problem: a 503 Problem with retryable: false is not retried", async () => {
    const hits = await start((_req, res) =>
      void res.writeHead(503, { "content-type": "application/problem+json" }).end(JSON.stringify({ status: 503, retryable: false })),
    );
    const error = await get().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect((error as UpstreamError).retryable).toBe(false);
    expect(hits.length).toBe(1);
  });

  it("retry-max-two: three 503s give three requests and then the error", async () => {
    const hits = await start(status(503));
    await expect(get()).rejects.toBeInstanceOf(UpstreamError);
    expect(hits.length).toBe(3);
    expect(sleeps).toEqual([25, 50]);
  });

  it("retry-budget-10pct: after 100 calls with 10 retries spent, the next retriable failure is not retried", async () => {
    const seen = new Map<string, number>();
    const hits = await start((req, res) => {
      const url = req.url ?? "";
      const n = (seen.get(url) ?? 0) + 1;
      seen.set(url, n);
      status(url.startsWith("/flaky") && n === 1 ? 503 : url === "/fail" ? 503 : 200)(req, res);
    });
    for (let i = 0; i < 89; i++) await get(`/ok${i}`);
    for (let i = 0; i < 10; i++) expect((await get(`/flaky${i}`)).status).toBe(200);
    expect(hits.length).toBe(109);
    await expect(get("/fail")).rejects.toBeInstanceOf(UpstreamError);
    expect(hits.length).toBe(110);
  });

  it("retry-no-budget-left: a retry that would start with no request budget left is not made", async () => {
    const hits = await start(status(503));
    // 70 ms left: after the 50 ms wait nothing remains beyond the 50 ms margin.
    await expect(get("/x", 70)).rejects.toBeInstanceOf(UpstreamError);
    expect(hits.length).toBe(1);
  });

  it("bulkhead-32: the 33rd concurrent call is refused without a network call", async () => {
    const held: ServerResponse[] = [];
    const hits = await start((_req, res) => void held.push(res));
    const calls = Array.from({ length: 32 }, (_, i) => get(`/h${i}`, 10_000).catch((e: unknown) => e));
    await vi_waitFor(() => held.length === 32);
    await expect(get("/33", 10_000)).rejects.toBeInstanceOf(OutboundUnavailable);
    expect(hits.length).toBe(32);
    for (const res of held) res.writeHead(200).end("ok");
    const results = await Promise.all(calls);
    expect(results.every((r) => (r as { status?: number }).status === 200)).toBe(true);
  });

  it("timeouts-from-budget: with 300 ms remaining, a server that answers after 400 ms gives UpstreamError at about 250 ms", async () => {
    const none = { ...TARGET_DEFAULTS, retries: 0 };
    await start((_req, res) => void setTimeout(() => res.writeHead(200).end("late"), 400).unref(), {
      default: none,
      openfga: none,
      permissions: none,
      edgeAuth: none,
    });
    const started = Date.now();
    await expect(get("/slow", 300)).rejects.toBeInstanceOf(UpstreamError);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(230);
    expect(took).toBeLessThan(380);
  });
});

describe("outbound-retry parts", () => {
  it("only GET, HEAD, PUT or a keyed call may repeat", () => {
    expect(isRepeatable("GET", undefined)).toBe(true);
    expect(isRepeatable("HEAD", undefined)).toBe(true);
    expect(isRepeatable("PUT", undefined)).toBe(true);
    expect(isRepeatable("POST", {})).toBe(false);
    expect(isRepeatable("DELETE", undefined)).toBe(false);
    expect(isRepeatable("POST", { "idempotency-key": "a" })).toBe(true);
  });

  it("the delay is full jitter and capped", () => {
    expect(jitterDelay(0, () => 0)).toBe(0);
    expect(jitterDelay(2, () => 0.999)).toBe(199);
    expect(jitterDelay(10, () => 0.999)).toBe(999);
  });

  it("the budget allows a floor in a quiet period, then 10% of calls, and forgets after the window", () => {
    let t = 0;
    const b = new RetryBudget(() => t);
    b.recordCall();
    expect([b.tryRetry(), b.tryRetry(), b.tryRetry(), b.tryRetry()]).toEqual([true, true, true, false]);
    for (let i = 0; i < 100; i++) b.recordCall();
    expect(b.tryRetry()).toBe(true);
    t = 120_000;
    expect(b.tryRetry()).toBe(true);
  });
});

async function vi_waitFor(cond: () => boolean): Promise<void> {
  const until = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > until) throw new Error("condition not met in 5 s");
    await new Promise((r) => setTimeout(r, 10));
  }
}
