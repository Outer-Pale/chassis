/** Work the drain waits for. Stops taking new work and resolves when the work in progress is done. */
export type Drainer = () => Promise<void> | void;

/** The ready and draining state of the process, shared with the health routes. */
export interface Lifecycle {
  readonly ready: boolean;
  readonly draining: boolean;
  /** The service has started and can take work. Ignored once draining. */
  markReady(): void;
  /** Not ready from now on. Idempotent. */
  startDrain(): void;
  registerDrainer(fn: Drainer): void;
  /** The registered drainers, in registration order. */
  drainers(): readonly Drainer[];
}

/** A fresh lifecycle. Services use the shared {@link lifecycle}; tests make their own. */
export function createLifecycle(): Lifecycle {
  let ready = false;
  let draining = false;
  const fns: Drainer[] = [];
  return {
    get ready() {
      return ready && !draining;
    },
    get draining() {
      return draining;
    },
    markReady() {
      if (!draining) ready = true;
    },
    startDrain() {
      draining = true;
      ready = false;
    },
    registerDrainer(fn) {
      fns.push(fn);
    },
    drainers: () => fns,
  };
}

/** The process-wide lifecycle. */
export const lifecycle: Lifecycle = createLifecycle();

/** Registers work for the drain to wait for, on the shared {@link lifecycle}. */
export function registerDrainer(fn: Drainer): void {
  lifecycle.registerDrainer(fn);
}
