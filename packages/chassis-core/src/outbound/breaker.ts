import { BrokenCircuitError, SamplingBreaker, circuitBreaker, handleWhen } from "cockatiel";
import type { CircuitBreakerPolicy } from "cockatiel";
import { TARGET_DEFAULTS } from "./config.js";
import type { TargetSettingsType } from "./config.js";
import { UpstreamError } from "./errors.js";

/** What the client tells its reporter when a breaker opens. One call per opening. */
export interface BreakerReport {
  target: string;
  event: "chassis.outbound.breaker_open";
}

export type OutboundReport = (report: BreakerReport) => void;

export interface S1Breaker {
  readonly policy: CircuitBreakerPolicy;
}

/**
 * The breaker of finding S-1 (checkpoint-scenarios S5), on for every target with no switch to turn it off (ADR 0020).
 * It opens when MORE than 50% of the calls in a 10 s window fail, at least 20 calls in that window, stays open 5 s,
 * then lets one probe call through. `minimumRps: 2` over the 10 s window is "at least 20 calls in 10 s".
 * Only `UpstreamError` counts: network errors and 502, 503, 504. A 4xx never does.
 */
export function s1Breaker(options: { target: string; report: OutboundReport; settings?: TargetSettingsType["breaker"] }): S1Breaker {
  const b = options.settings ?? TARGET_DEFAULTS.breaker;
  const policy = circuitBreaker(
    handleWhen((error) => error instanceof UpstreamError),
    {
      halfOpenAfter: b.halfOpenAfterMs,
      breaker: new SamplingBreaker({ threshold: b.threshold, duration: b.windowMs, minimumRps: b.minimumRps }),
    },
  );
  policy.onBreak(() => options.report({ target: options.target, event: "chassis.outbound.breaker_open" }));
  return { policy };
}

export function isBrokenCircuit(error: unknown): boolean {
  return error instanceof BrokenCircuitError;
}
