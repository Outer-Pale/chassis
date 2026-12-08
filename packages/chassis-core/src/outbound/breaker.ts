import { metrics } from "@opentelemetry/api";
import type { ObservableResult } from "@opentelemetry/api";
import { BrokenCircuitError, CircuitState, SamplingBreaker, circuitBreaker, handleWhen } from "cockatiel";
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
  /** Stop reporting this breaker in the state gauge. */
  stop(): void;
}

/**
 * The breaker state gauge, per `target`: 0 closed, 1 open, 2 half-open (a probe may go through). Read by the breaker-open
 * alert, which must test `!= 0`: a broken target reads 1 for at most `halfOpenAfterMs` per opening, then 2.
 */
export const BREAKER_STATE_GAUGE = "chassis.outbound.breaker.state";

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
  let openedAt = 0;
  policy.onBreak(() => {
    openedAt = Date.now();
    options.report({ target: options.target, event: "chassis.outbound.breaker_open" });
  });
  // cockatiel stays Open until the next call after `halfOpenAfter`; by then a probe would be let through, so read half-open.
  const gauge = metrics.getMeter("@outer-pale/chassis-core").createObservableGauge(BREAKER_STATE_GAUGE, {
    description: "Outbound circuit breaker state per target: 0 closed, 1 open, 2 half-open",
    unit: "{state}",
  });
  const observe = (result: ObservableResult): void => {
    const state = policy.state;
    const probing = state === CircuitState.HalfOpen || (state === CircuitState.Open && Date.now() - openedAt >= b.halfOpenAfterMs);
    result.observe(state === CircuitState.Closed ? 0 : probing ? 2 : 1, { target: options.target });
  };
  gauge.addCallback(observe);
  return { policy, stop: () => gauge.removeCallback(observe) };
}

export function isBrokenCircuit(error: unknown): boolean {
  return error instanceof BrokenCircuitError;
}
