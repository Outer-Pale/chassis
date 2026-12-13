import { monitorEventLoopDelay } from "node:perf_hooks";
import { metrics } from "@opentelemetry/api";

/** The event-loop delay at the 99th percentile over the current window, in seconds (Node.js runtime semantic conventions; ADR 0018). */
export const EVENT_LOOP_DELAY_P99 = "nodejs.eventloop.delay.p99";

/**
 * Samples the event-loop delay every 20 ms and reports its 99th percentile over the current window. The window starts
 * afresh every `OTEL_METRIC_EXPORT_INTERVAL` (default 60 s) on its own timer, not when a reader collects, so every
 * reader sees the same value. The first sign of an overloaded Node process (ADR 0018). Returns a function that stops it.
 */
export function startEventLoopDelay(windowMs = Number(process.env["OTEL_METRIC_EXPORT_INTERVAL"]) || 60_000): () => void {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  const gauge = metrics.getMeter("@outer-pale/chassis-core").createObservableGauge(EVENT_LOOP_DELAY_P99, {
    description: "Event-loop delay, 99th percentile over the current window",
    unit: "s",
  });
  // With no sample yet the histogram reads about 0; nanoseconds to seconds.
  const observe = (result: { observe(value: number): void }): void => result.observe(histogram.percentile(99) / 1e9);
  gauge.addCallback(observe);
  const timer = setInterval(() => histogram.reset(), windowMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    gauge.removeCallback(observe);
    histogram.disable();
  };
}
