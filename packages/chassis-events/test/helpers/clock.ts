import type { RetryClock } from "../../src/consumer/retry.js";

/** A clock that moves only when a test says so: `advance(ms)` runs every timer that falls due, in order. */
export interface ManualClock extends RetryClock {
  /** The waits asked for so far, in order (after jitter). */
  readonly waits: number[];
  /** Timers waiting. */
  pending(): number;
  /** Moves time forward and runs the timers that fall due. Resolves after they have been called (not after their work). */
  advance(ms: number): void;
}

export function manualClock(): ManualClock {
  let now = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const waits: number[] = [];
  let id = 0;
  return {
    waits,
    pending: () => timers.size,
    setTimer(run, ms) {
      waits.push(ms);
      const mine = (id += 1);
      timers.set(mine, { at: now + ms, run });
      return () => void timers.delete(mine);
    },
    advance(ms) {
      now += ms;
      for (const [k, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at <= now) {
          timers.delete(k);
          t.run();
        }
      }
    },
  };
}
