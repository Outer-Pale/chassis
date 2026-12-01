import { Pool } from "undici";
import { s1Breaker, isBrokenCircuit } from "./breaker.js";
import type { OutboundReport, S1Breaker } from "./breaker.js";
import { OutboundDeadline, OutboundUnavailable, UpstreamError } from "./errors.js";

export interface OutboundTarget {
  /** Origin of the target, for example `http://openfga:8080`. */
  url: string;
}

export interface CreateOutboundOptions {
  targets: Record<string, OutboundTarget>;
  report: OutboundReport;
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

/** Margin kept back from the budget for the caller's own work. */
const BUDGET_MARGIN_MS = 50;

/**
 * One undici Pool and one S-1 breaker per named target. The breaker is built for every target; there is no option to omit it.
 * Throws `OutboundDeadline` (no budget), `OutboundUnavailable` (breaker open) or `UpstreamError` (network error, 502, 503, 504).
 * Any other response, 4xx included, is returned.
 */
export function createOutbound(options: CreateOutboundOptions): Outbound {
  const entries = new Map<string, { pool: Pool; breaker: S1Breaker }>();
  for (const [name, target] of Object.entries(options.targets)) {
    entries.set(name, {
      pool: new Pool(target.url, { connections: 32, connect: { timeout: 2_000 } }),
      breaker: s1Breaker({ target: name, report: options.report }),
    });
  }

  return {
    async request(name, req) {
      const entry = entries.get(name);
      if (entry === undefined) throw new Error(`unknown outbound target "${name}"`);
      if (req.remainingMs <= 0) throw new OutboundDeadline(name);
      const timeoutMs = Math.max(req.remainingMs - BUDGET_MARGIN_MS, 1);

      const attempt = async (): Promise<OutboundResponse> => {
        let response: OutboundResponse;
        try {
          const res = await entry.pool.request({
            method: req.method as "GET",
            path: req.path,
            headers: { ...req.headers, "x-chassis-budget-ms": String(Math.floor(req.remainingMs)) },
            body: req.body,
            headersTimeout: timeoutMs,
            bodyTimeout: timeoutMs,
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
          throw new UpstreamError(name, `"${name}" answered ${response.status}`, { status: response.status });
        }
        return response;
      };

      try {
        return await entry.breaker.policy.execute(attempt);
      } catch (error) {
        if (isBrokenCircuit(error)) throw new OutboundUnavailable(name);
        throw error;
      }
    },
    async close() {
      await Promise.all([...entries.values()].map((e) => e.pool.close()));
    },
  };
}
