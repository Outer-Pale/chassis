import { metrics } from "@opentelemetry/api";
import type { MeterProvider, ObservableResult } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";
import { EVENT_LOOP_DELAY_P99, startEventLoopDelay } from "../src/telemetry/event-loop.js";

// M25 (ADR 0018): the event-loop delay is a chassis metric.

type Callback = (result: ObservableResult) => void;
const callbacks: Callback[] = [];
let unit: string | undefined;
let name: string | undefined;
metrics.setGlobalMeterProvider({
  getMeter: () => ({
    createObservableGauge: (n: string, opts?: { unit?: string }) => {
      name = n;
      unit = opts?.unit;
      return {
        addCallback: (cb: Callback) => void callbacks.push(cb),
        removeCallback: (cb: Callback) => void callbacks.splice(callbacks.indexOf(cb), 1),
      };
    },
  }),
} as unknown as MeterProvider);

const read = (): number[] => {
  const seen: number[] = [];
  for (const cb of callbacks) cb({ observe: (v: number) => void seen.push(v) } as ObservableResult);
  return seen;
};
const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("event-loop delay gauge", () => {
  it("reports the p99 delay in seconds over the window, the same to every reader, then starts afresh, and stops", async () => {
    const stop = startEventLoopDelay(400);
    expect(name).toBe(EVENT_LOOP_DELAY_P99);
    expect(unit).toBe("s");
    await tick(60);
    // Block the loop for about 150 ms.
    const until = Date.now() + 150;
    while (Date.now() < until) {
      /* busy */
    }
    await tick(60);
    const [blocked] = read();
    expect(blocked).toBeGreaterThan(0.1);
    expect(blocked).toBeLessThan(5);
    // A second reader in the same window sees the same delay.
    expect(read()[0]).toBe(blocked);
    await tick(450);
    const [quiet] = read();
    expect(quiet).toBeLessThan(0.1);
    stop();
    expect(read()).toEqual([]);
  });
});
