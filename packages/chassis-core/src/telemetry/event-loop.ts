import { monitorEventLoopDelay } from "node:perf_hooks";
import { metrics } from "@opentelemetry/api";

/** The event-loop delay at the 99th percentile since the last export, in seconds (Node.js runtime semantic conventions; ADR 0018). */
export const EVENT_LOOP_DELAY_P99 = "nodejs.eventloop.delay.p99";

/**
 * Samples the event-loop delay every 20 ms and reports its 99th percentile over each export interval, then starts the
 * next interval afresh. The first sign of an overloaded Node process (ADR 0018). Returns a function that stops it.
 */
export function startEventLoopDelay(): () => void {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  const gauge = metrics.getMeter("@outer-pale/chassis-core").createObservableGauge(EVENT_LOOP_DELAY_P99, {
    description: "Event-loop delay, 99th percentile over the export interval",
    unit: "s",
  });
  const observe = (result: { observe(value: number): void }): void => {
    // With no sample yet the histogram reads 0; nanoseconds to seconds.
    result.observe(histogram.percentile(99) / 1e9);
    histogram.reset();
  };
  gauge.addCallback(observe);
  return () => {
    gauge.removeCallback(observe);
    histogram.disable();
  };
}
