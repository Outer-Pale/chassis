import type { ChassisLogger } from "../log/logger.js";
import { flushTelemetry } from "../telemetry/shutdown.js";
import { lifecycle as sharedLifecycle, type Lifecycle } from "./state.js";

/** The longest a drain may take before the process exits non-zero (REQ-3.13, ADR 0028). */
export const DRAIN_DEADLINE_MS = 20_000;

export interface InstallDrainOptions {
  lifecycle?: Lifecycle;
  /** Flushes telemetry at the end. Defaults to the SDK started by the `--import` hook. */
  flush?: () => Promise<void>;
  /** Replaces `process.exit` in tests. */
  exit?: (code: number) => void;
  /** Replaces the 20 s deadline in tests. */
  deadlineMs?: number;
}

/**
 * On SIGTERM: report not ready, tell every registered drainer to stop taking new work
 * and finish the work in progress, flush telemetry and exit 0. If that is not done
 * within the deadline, exit 1.
 */
export function installDrain(logger: ChassisLogger, options: InstallDrainOptions = {}): void {
  const state = options.lifecycle ?? sharedLifecycle;
  const flush = options.flush ?? flushTelemetry;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const deadlineMs = options.deadlineMs ?? DRAIN_DEADLINE_MS;
  let started = false;

  process.on("SIGTERM", () => {
    if (started) return;
    started = true;
    state.startDrain();
    logger.info({ event: "chassis.drain.started" }, "drain started");

    const timer = setTimeout(() => {
      logger.error({ event: "chassis.drain.deadline" }, "drain deadline passed");
      exit(1);
    }, deadlineMs);

    void (async () => {
      try {
        await Promise.all(state.drainers().map((fn) => fn()));
        logger.info({ event: "chassis.drain.complete" }, "drain complete");
        await flush();
        clearTimeout(timer);
        exit(0);
      } catch (error) {
        clearTimeout(timer);
        logger.error({ event: "chassis.drain.failed", error: String(error) }, "drain failed");
        exit(1);
      }
    })();
  });
}
