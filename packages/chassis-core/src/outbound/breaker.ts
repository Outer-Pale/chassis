import { metrics } from "@opentelemetry/api";
import type { ObservableResult } from "@opentelemetry/api";
import { BrokenCircuitError, CircuitState, circuitBreaker, handleWhen } from "cockatiel";
import type { CircuitBreakerPolicy, IBreaker } from "cockatiel";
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
 * The S-1 window: the calls of the last `windowMs`, by time. It opens when at least `threshold` of them failed (50% or
 * more: Harry, 12 Dec 2026) and there were at least `minimumRps` per second of the window (at least one call). cockatiel's
 * SamplingBreaker opens only above the threshold, keeps old calls in the window while traffic is low, and refuses a
 * threshold of 1 (skeleton review L14).
 */
class S1Window implements IBreaker {
  private calls: { at: number; ok: boolean }[] = [];
  private readonly threshold: number;
  private readonly windowMs: number;
  private readonly minimumCalls: number;
  constructor(threshold: number, windowMs: number, minimumRps: number) {
    this.threshold = threshold;
    this.windowMs = windowMs;
    this.minimumCalls = Math.max(1, Math.ceil((minimumRps * windowMs) / 1000));
  }
  get state(): unknown {
    return { calls: this.calls.map((c) => ({ ...c })) };
  }
  set state(value: unknown) {
    this.calls = (value as { calls: { at: number; ok: boolean }[] }).calls.map((c) => ({ ...c }));
  }
  success(state: CircuitState): void {
    if (state === CircuitState.HalfOpen) this.calls = [];
    this.push(true);
  }
  failure(state: CircuitState): boolean {
    this.push(false);
    if (state !== CircuitState.Closed) return true;
    if (this.calls.length < this.minimumCalls) return false;
    const failures = this.calls.filter((c) => !c.ok).length;
    // Divide rather than multiply: 0.55 * 100 is 55.000000000000007 in floating point, so 55 of 100 would stay closed.
    return failures / this.calls.length >= this.threshold;
  }
  private push(ok: boolean): void {
    const now = Date.now();
    this.calls.push({ at: now, ok });
    let drop = 0;
    while (drop < this.calls.length && now - this.calls[drop]!.at >= this.windowMs) drop += 1;
    if (drop > 0) this.calls.splice(0, drop);
  }
}

/**
 * The breaker of finding S-1 (checkpoint-scenarios S5), on for every target with no switch to turn it off (ADR 0020).
 * It opens when 50% or more of the calls in the last 10 s fail, at least 20 calls in that window, stays open 5 s,
 * then lets one probe call through. `minimumRps: 2` over the 10 s window is "at least 20 calls in 10 s".
 * Only `UpstreamError` counts: network errors and 502, 503, 504. A 4xx never does.
 */
export function s1Breaker(options: { target: string; report: OutboundReport; settings?: TargetSettingsType["breaker"] }): S1Breaker {
  const b = options.settings ?? TARGET_DEFAULTS.breaker;
  const policy = circuitBreaker(
    handleWhen((error) => error instanceof UpstreamError),
    {
      halfOpenAfter: b.halfOpenAfterMs,
      breaker: new S1Window(b.threshold, b.windowMs, b.minimumRps),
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
