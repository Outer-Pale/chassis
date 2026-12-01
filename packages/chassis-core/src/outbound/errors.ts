/** A network error, or a 502, 503 or 504 from the target. The breaker counts these and nothing else. */
export class UpstreamError extends Error {
  readonly target: string;
  readonly status: number | undefined;

  constructor(target: string, message: string, options?: { status?: number; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "UpstreamError";
    this.target = target;
    this.status = options?.status;
  }
}

/** The target's breaker is open: no network call was made. Callers map it to a 503 Problem with `retryable: true`. */
export class OutboundUnavailable extends Error {
  readonly target: string;
  readonly retryable = true;

  constructor(target: string) {
    super(`outbound target "${target}" is unavailable (circuit open)`);
    this.name = "OutboundUnavailable";
    this.target = target;
  }
}

/** No time budget was left, so no network call was made. Callers map it to a 504 Problem. */
export class OutboundDeadline extends Error {
  readonly target: string;

  constructor(target: string) {
    super(`no time budget left for a call to "${target}"`);
    this.name = "OutboundDeadline";
    this.target = target;
  }
}
