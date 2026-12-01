const HOOK = Symbol.for("chassis.telemetry.shutdown");

type Hooked = { [HOOK]?: () => Promise<void> };

/** Called by the `--import` hook once the SDK has started. */
export function setTelemetryShutdown(fn: () => Promise<void>): void {
  (globalThis as Hooked)[HOOK] = fn;
}

/** Flushes and stops OpenTelemetry. Does nothing when the SDK was never started. */
export async function flushTelemetry(): Promise<void> {
  await (globalThis as Hooked)[HOOK]?.();
}
