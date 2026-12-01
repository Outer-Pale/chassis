/** Work the drain waits for. Stops taking new work and resolves when the work in progress is done. */
export type Drainer = () => Promise<void> | void;

/** A readiness check: resolves `true` when healthy, or a short reason when not. Rejecting also counts as failing. */
export type ReadinessCheck = () => Promise<true | string>;

/** Options of a readiness check. */
export interface ReadinessCheckOptions {
  /** Reported in `/readyz` when failing, but never makes it answer 503 (R-6, D-28). Default false. */
  readonly informational?: boolean;
}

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
  /** Adds a check `/readyz` runs on every call, after the ready and draining state. */
  addReadinessCheck(name: string, check: ReadinessCheck, options?: ReadinessCheckOptions): void;
  /** The registered readiness checks, in registration order. */
  readinessChecks(): readonly { readonly name: string; readonly check: ReadinessCheck; readonly informational: boolean }[];
}

/** A fresh lifecycle. Services use the shared {@link lifecycle}; tests make their own. */
export function createLifecycle(): Lifecycle {
  let ready = false;
  let draining = false;
  const fns: Drainer[] = [];
  const checks: { name: string; check: ReadinessCheck; informational: boolean }[] = [];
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
    addReadinessCheck(name, check, options) {
      checks.push({ name, check, informational: options?.informational === true });
    },
    readinessChecks: () => checks,
  };
}

/** The process-wide lifecycle. */
export const lifecycle: Lifecycle = createLifecycle();

/** Registers work for the drain to wait for, on the shared {@link lifecycle}. */
export function registerDrainer(fn: Drainer): void {
  lifecycle.registerDrainer(fn);
}
