import { createHash } from "node:crypto";
import { SpanStatusCode, context, trace } from "@opentelemetry/api";
import type { ChassisLogger } from "../log/logger.js";
import { flushTelemetry } from "../telemetry/shutdown.js";

const MAX_MESSAGE = 1024;
const FLUSH_LIMIT_MS = 2000;

/** The kind of context a failure was caught in (ADR 0021 names). */
export type ContextKind = "request" | "message" | "job" | "system";

export interface ReportOptions {
  /** The stable event code of this failure. */
  event: string;
  contextKind: ContextKind;
  tenant?: string | null;
  correlationId?: string | null;
}

function parts(error: unknown): { type: string; message: string; stack: string } {
  if (error instanceof Error) {
    return { type: error.constructor.name || error.name, message: error.message, stack: error.stack ?? "" };
  }
  return { type: "NonError", message: String(error), stack: "" };
}

/** Error class, event code and the first stack frame in the service's own code. */
export function fingerprint(type: string, event: string, stack: string): string {
  const frame =
    stack
      .split("\n")
      .slice(1)
      .find((l) => !l.includes("node_modules") && !l.includes("node:") && l.trim().startsWith("at ")) ?? "";
  const stable = frame.trim().replace(/:\d+:\d+\)?$/, "").replace(/^at /, "");
  return createHash("sha256").update(`${type}|${event}|${stable}`).digest("hex").slice(0, 16);
}

/**
 * Writes exactly one `error` log record for an unexpected failure and marks the
 * active span as failed. Never throws: reporting never fails the work.
 */
export function reportException(logger: ChassisLogger, error: unknown, options: ReportOptions): void {
  try {
    const { type, message, stack } = parts(error);
    trace.getSpan(context.active())?.setStatus({ code: SpanStatusCode.ERROR });
    logger.error(
      {
        event: options.event,
        tenant: options.tenant ?? null,
        correlation_id: options.correlationId ?? null,
        context_kind: options.contextKind,
        "exception.type": type,
        "exception.message": message.slice(0, MAX_MESSAGE),
        "exception.stacktrace": stack,
        fingerprint: fingerprint(type, options.event, stack),
      },
      "unexpected failure",
    );
  } catch {
    // A failed report must not fail the work.
  }
}

export interface InstallReporterOptions {
  /** Flushes telemetry before exit. Defaults to the SDK started by the `--import` hook. */
  flush?: () => Promise<void>;
  /** Replaces `process.exit` in tests. */
  exit?: (code: number) => void;
}

/**
 * Reports an uncaught error or unhandled rejection once, flushes for at most
 * 2 s, then exits non-zero (C0024 E-1, F-2).
 */
export function installReporter(logger: ChassisLogger, options: InstallReporterOptions = {}): void {
  const flush = options.flush ?? flushTelemetry;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let dying = false;

  const die = (error: unknown, event: string): void => {
    if (dying) return;
    dying = true;
    reportException(logger, error, { event, contextKind: "system" });
    const timer = new Promise<void>((resolve) => setTimeout(resolve, FLUSH_LIMIT_MS));
    const done = flush().catch(() => undefined);
    void Promise.race([done, timer]).finally(() => exit(1));
  };

  process.on("uncaughtException", (e) => die(e, "chassis.exception.uncaught"));
  process.on("unhandledRejection", (e) => die(e, "chassis.exception.unhandled_rejection"));
}
