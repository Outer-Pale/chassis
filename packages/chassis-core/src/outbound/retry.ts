/** Base and cap of the full-jitter delay between attempts, in ms. */
const BASE_MS = 50;
const CAP_MS = 1_000;

/** Methods that are safe to repeat. A POST or PATCH needs an `Idempotency-Key`. */
const SAFE_METHODS = new Set(["GET", "HEAD", "PUT"]);

export function isRepeatable(method: string, headers: Record<string, string> | undefined): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) return true;
  return Object.keys(headers ?? {}).some((h) => h.toLowerCase() === "idempotency-key");
}

/** Full jitter: a random delay between 0 and `min(cap, base * 2^attempt)`. `attempt` counts retries from 0. */
export function jitterDelay(attempt: number, random: () => number): number {
  return Math.floor(random() * Math.min(CAP_MS, BASE_MS * 2 ** attempt));
}

/** Seconds from a `Retry-After` header, or `undefined` when it is absent or not a plain number of seconds. */
export function retryAfterMs(value: string | string[] | undefined): number | undefined {
  const text = Array.isArray(value) ? value[0] : value;
  if (text === undefined || !/^\d+$/.test(text.trim())) return undefined;
  return Number(text.trim()) * 1000;
}

/** True when a Problem body says `retryable: false`. Anything else, including a body that is not JSON, says nothing. */
export function problemSaysFinal(body: Buffer): boolean {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    return typeof parsed === "object" && parsed !== null && (parsed as { retryable?: unknown }).retryable === false;
  } catch {
    return false;
  }
}

/** Length of the window the budget looks back over. */
const WINDOW_MS = 60_000;
const BUCKET_MS = 1_000;
/** A quiet target may still retry this many times, so one early failure is not left without a retry. */
const FLOOR = 3;
const SHARE = 0.1;

/**
 * Per-target retry budget: over a sliding window, retries may not exceed 10% of calls (D-05).
 * cockatiel has no such thing, so this is the small piece written by hand.
 */
export class RetryBudget {
  readonly #now: () => number;
  readonly #buckets = new Map<number, { calls: number; retries: number }>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  #bucket(): { calls: number; retries: number } {
    const at = Math.floor(this.#now() / BUCKET_MS);
    for (const key of this.#buckets.keys()) if (key <= at - WINDOW_MS / BUCKET_MS) this.#buckets.delete(key);
    let b = this.#buckets.get(at);
    if (b === undefined) {
      b = { calls: 0, retries: 0 };
      this.#buckets.set(at, b);
    }
    return b;
  }

  recordCall(): void {
    this.#bucket().calls += 1;
  }

  #totals(): { calls: number; retries: number } {
    this.#bucket();
    let calls = 0;
    let retries = 0;
    for (const b of this.#buckets.values()) {
      calls += b.calls;
      retries += b.retries;
    }
    return { calls, retries };
  }

  /** Takes one retry from the budget when there is room, and says whether it did. */
  tryRetry(): boolean {
    const { calls, retries } = this.#totals();
    if (retries >= Math.max(FLOOR, SHARE * calls)) return false;
    this.#bucket().retries += 1;
    return true;
  }
}
