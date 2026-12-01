import { context, trace, isSpanContextValid } from "@opentelemetry/api";
import pino from "pino";
import type { Logger } from "pino";

/** The cap on one log line, in bytes (design checkpoint 4.10, REQ-3.8). */
const MAX_LINE_BYTES = 15_000;
const TRUNCATED = "...[truncated]";

/** The nine fields every chassis log line carries, in this order. */
const FIXED_FIELDS = [
  "time",
  "level",
  "msg",
  "service",
  "tenant",
  "trace_id",
  "span_id",
  "correlation_id",
  "event",
] as const;

export type ChassisLogger = Logger;

export interface ChassisLoggerOptions {
  /** The service name, written to every line. */
  service: string;
  /** The service version, written as `service_version` when given. */
  version?: string;
  /** Declared secrets: name to value. Fields with these names, and any value containing a secret value, are removed. */
  secrets?: Readonly<Record<string, string>>;
  /** The minimum level. Defaults to `info`. */
  level?: string;
  /** Where finished lines go. Defaults to standard output. */
  write?: (line: string) => void;
}

const bytes = (s: string): number => Buffer.byteLength(s);

function scrub(value: unknown, names: ReadonlySet<string>, values: readonly string[]): unknown {
  if (typeof value === "string") {
    return values.some((v) => value.includes(v)) ? undefined : value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => scrub(v, names, values)).filter((v) => v !== undefined);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (names.has(k)) continue;
      const s = scrub(v, names, values);
      if (s !== undefined) out[k] = s;
    }
    return out;
  }
  return value;
}

function removeFrom(msg: string, values: readonly string[]): string {
  let out = msg;
  for (const v of values) out = out.split(v).join("");
  return out;
}

function cap(record: Record<string, unknown>): string {
  let line = JSON.stringify(record);
  for (let i = 0; i < 64 && bytes(line) > MAX_LINE_BYTES; i += 1) {
    let key = "";
    let size = -1;
    for (const [k, v] of Object.entries(record)) {
      if (k === "time" || k === "level") continue;
      const n = bytes(typeof v === "string" ? v : (JSON.stringify(v) ?? ""));
      if (n > size) {
        size = n;
        key = k;
      }
    }
    if (key === "") break;
    const v = record[key];
    const text = typeof v === "string" ? v : (JSON.stringify(v) ?? "");
    const over = bytes(line) - MAX_LINE_BYTES;
    const keep = Math.max(0, text.length - over - TRUNCATED.length - 8);
    record[key] = keep === 0 && text.length <= TRUNCATED.length ? "" : text.slice(0, keep) + TRUNCATED;
    line = JSON.stringify(record);
  }
  return line;
}

/** Shapes one pino line into the chassis form: nine fixed fields first, secrets removed, under the cap. */
export function shapeLine(raw: string, secrets: Readonly<Record<string, string>> = {}): string {
  const names = new Set(Object.keys(secrets));
  const values = Object.values(secrets).filter((v) => v.length > 0);
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const clean = scrub(parsed, names, values) as Record<string, unknown>;
  const record: Record<string, unknown> = {};
  for (const f of FIXED_FIELDS) {
    record[f] = f === "msg" ? removeFrom(String(parsed["msg"] ?? ""), values) : (clean[f] ?? null);
  }
  for (const [k, v] of Object.entries(clean)) {
    if (!(FIXED_FIELDS as readonly string[]).includes(k)) record[k] = v;
  }
  return `${cap(record)}\n`;
}

/**
 * The only logger a service uses. One JSON object per line on stdout, the nine
 * fixed fields always present, declared secrets removed, every line under 16 KB.
 */
export function createChassisLogger(options: ChassisLoggerOptions): ChassisLogger {
  const write = options.write ?? ((line: string) => void process.stdout.write(line));
  const base: Record<string, unknown> = { service: options.service };
  if (options.version !== undefined) base["service_version"] = options.version;
  return pino(
    {
      level: options.level ?? "info",
      base,
      messageKey: "msg",
      timestamp: () => `,"time":"${new Date().toISOString()}"`,
      formatters: { level: (label) => ({ level: label }) },
      mixin: () => {
        const span = trace.getSpan(context.active());
        const sc = span?.spanContext();
        return sc !== undefined && isSpanContextValid(sc)
          ? { trace_id: sc.traceId, span_id: sc.spanId }
          : {};
      },
    },
    { write: (raw: string) => write(shapeLine(raw, options.secrets)) },
  );
}
