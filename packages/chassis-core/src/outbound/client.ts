import { SpanKind, SpanStatusCode, context, isSpanContextValid, metrics, trace } from "@opentelemetry/api";
import { bulkhead, BulkheadRejectedError } from "cockatiel";
import { Pool } from "undici";
import { settingsFor } from "./config.js";
import type { OutboundSettingsType } from "./config.js";
import { s1Breaker, isBrokenCircuit } from "./breaker.js";
import type { OutboundReport, S1Breaker } from "./breaker.js";
import { RetryBudget, isRepeatable, jitterDelay, problemSaysFinal, retryAfterMs } from "./retry.js";
import { OutboundDeadline, OutboundUnavailable, UpstreamError } from "./errors.js";

export interface OutboundTarget {
  /** Origin of the target, for example `http://openfga:8080`. */
  url: string;
}

export interface CreateOutboundOptions {
  targets: Record<string, OutboundTarget>;
  /** The loaded `outbound` settings. Without them every target gets the S-1 defaults. */
  settings?: OutboundSettingsType;
  report: OutboundReport;
  /** Test hooks for time and chance. Production code leaves them out. */
  clock?: { now?: () => number; sleep?: (ms: number) => Promise<void>; random?: () => number };
}

export interface OutboundRequest {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** Time budget left for this call, in ms. Zero or less means no call is made. */
  remainingMs: number;
}

export interface OutboundResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export interface Outbound {
  request(target: string, request: OutboundRequest): Promise<OutboundResponse>;
  close(): Promise<void>;
}

/** The duration of calls to other services (OpenTelemetry HTTP semantic conventions; ADR 0018). */
export const CLIENT_REQUEST_DURATION = "http.client.request.duration";

/** The semantic-conventions advice for `http.client.request.duration`, in seconds. */
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];

/** Margin kept back from the budget for the caller's own work. */
const BUDGET_MARGIN_MS = 50;

/**
 * One undici Pool, one S-1 breaker, one bulkhead and one retry budget per named target. The breaker is built for every
 * target; there is no option to omit it. Retries sit outside the breaker, so every attempt is counted by it and an open
 * breaker ends the retries.
 * Throws `OutboundDeadline` (no budget), `OutboundUnavailable` (breaker open or bulkhead full) or `UpstreamError`
 * (network error, 502, 503, 504). Any other response, 4xx included, is returned.
 * Retries (at most the target's `retries`): only GET, HEAD, PUT or a call with an `Idempotency-Key`; only after a network
 * error, 502, 503, 504, or a 429 with `Retry-After`; never after a Problem with `retryable: false`, with no budget left,
 * or beyond 10% of the target's calls.
 */
export function createOutbound(options: CreateOutboundOptions): Outbound {
  const now = options.clock?.now ?? Date.now;
  const sleep = options.clock?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = options.clock?.random ?? Math.random;
  const entries = new Map<
    string,
    { pool: Pool; breaker: S1Breaker; bulkhead: ReturnType<typeof bulkhead>; retries: number; budget: RetryBudget }
  >();
  for (const [name, target] of Object.entries(options.targets)) {
    const ts = settingsFor(name, options.settings);
    entries.set(name, {
      pool: new Pool(target.url, { connections: ts.bulkhead, connect: { timeout: 2_000 } }),
      breaker: s1Breaker({ target: name, report: options.report, settings: ts.breaker }),
      bulkhead: bulkhead(ts.bulkhead, 0),
      retries: ts.retries,
      budget: new RetryBudget(now),
    });
  }

  const inner: Outbound = {
    async request(name, req) {
      const entry = entries.get(name);
      if (entry === undefined) throw new Error(`unknown outbound target "${name}"`);
      if (req.remainingMs <= 0) throw new OutboundDeadline(name);
      const deadline = now() + req.remainingMs;
      const repeatable = isRepeatable(req.method, req.headers);
      entry.budget.recordCall();

      const attempt = async (remainingMs: number): Promise<OutboundResponse> => {
        const timeoutMs = Math.max(remainingMs - BUDGET_MARGIN_MS, 1);
        let response: OutboundResponse;
        try {
          const res = await entry.pool.request({
            method: req.method as "GET",
            path: req.path,
            headers: { ...req.headers, "x-chassis-budget-ms": String(Math.floor(remainingMs)) },
            body: req.body,
            headersTimeout: timeoutMs,
            bodyTimeout: timeoutMs,
            // undici times short timeouts on a coarse tick (about 500 ms); this signal holds the call to its budget.
            signal: AbortSignal.timeout(timeoutMs),
          });
          response = {
            status: res.statusCode,
            headers: res.headers as OutboundResponse["headers"],
            body: Buffer.from(await res.body.arrayBuffer()),
          };
        } catch (cause) {
          throw new UpstreamError(name, `call to "${name}" failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
        }
        if (response.status === 502 || response.status === 503 || response.status === 504) {
          throw new UpstreamError(name, `"${name}" answered ${response.status}`, {
            status: response.status,
            retryable: !problemSaysFinal(response.body),
          });
        }
        return response;
      };

      const once = async (remainingMs: number): Promise<OutboundResponse> => {
        try {
          return await entry.breaker.policy.execute(() => entry.bulkhead.execute(() => attempt(remainingMs)));
        } catch (error) {
          if (isBrokenCircuit(error)) throw new OutboundUnavailable(name);
          if (error instanceof BulkheadRejectedError) throw new OutboundUnavailable(name, "bulkhead full");
          throw error;
        }
      };

      /** Whether one more attempt is allowed: safe to repeat, retries left, time left after the wait, budget left. */
      const shouldRetry = (done: number, delayMs: number): boolean => {
        if (!repeatable || done >= entry.retries) return false;
        if (deadline - now() - delayMs <= BUDGET_MARGIN_MS) return false;
        return entry.budget.tryRetry();
      };

      for (let n = 0; ; n++) {
        let delayMs: number;
        try {
          const response = await once(deadline - now());
          const wait = response.status === 429 ? retryAfterMs(response.headers["retry-after"]) : undefined;
          if (wait === undefined) return response;
          delayMs = wait;
          if (!shouldRetry(n, delayMs)) return response;
        } catch (error) {
          if (!(error instanceof UpstreamError) || !error.retryable) throw error;
          delayMs = jitterDelay(n, random);
          if (!shouldRetry(n, delayMs)) throw error;
        }
        await sleep(delayMs);
      }
    },
    async close() {
      for (const e of entries.values()) e.breaker.stop();
      await Promise.all([...entries.values()].map((e) => e.pool.close()));
    },
  };

  const tracer = trace.getTracer("@outer-pale/chassis-core");
  const duration = metrics.getMeter("@outer-pale/chassis-core").createHistogram(CLIENT_REQUEST_DURATION, {
    description: "Duration of HTTP client requests to other services, retries included",
    unit: "s",
    advice: { explicitBucketBoundaries: BUCKETS },
  });
  return {
    // One client span per call, retries included, a child of the active span. Its traceparent goes with every attempt,
    // so the target's server span joins the caller's trace (OPS-01, ADR 0016).
    async request(name, req) {
      const span = tracer.startSpan(`${req.method} ${name}`, {
        kind: SpanKind.CLIENT,
        attributes: { "http.request.method": req.method, "server.address": name, "url.path": req.path.split("?")[0] ?? "" },
      });
      const sc = span.spanContext();
      const sent = isSpanContextValid(sc)
        ? { ...req, headers: { ...req.headers, traceparent: `00-${sc.traceId}-${sc.spanId}-${(sc.traceFlags & 0xff).toString(16).padStart(2, "0")}` } }
        : req;
      const started = performance.now();
      const attributes = { "http.request.method": req.method, "server.address": name };
      try {
        const res = await context.with(trace.setSpan(context.active(), span), () => inner.request(name, sent));
        span.setAttribute("http.response.status_code", res.status);
        duration.record((performance.now() - started) / 1000, {
          ...attributes,
          "http.response.status_code": res.status,
          // The HTTP conventions: an answer of 400 or more is an error, named by its status.
          ...(res.status >= 400 ? { "error.type": String(res.status) } : {}),
        });
        return res;
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        // The error class names the failure: OutboundDeadline, OutboundUnavailable (breaker or bulkhead), UpstreamError.
        const status = (error as { status?: unknown }).status;
        duration.record((performance.now() - started) / 1000, {
          ...attributes,
          "error.type": error instanceof Error ? error.name : "error",
          ...(typeof status === "number" ? { "http.response.status_code": status } : {}),
        });
        throw error;
      } finally {
        span.end();
      }
    },
    close: () => inner.close(),
  };
}
