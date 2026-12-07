import Value from "typebox/value";
import { EnvelopeSchema, type Envelope } from "./envelope.js";

const REQUIRED = Object.keys(EnvelopeSchema.properties).filter((k) => EnvelopeSchema.required.includes(k as never));
/** Commands and audit records carry no `aggregateversion`; every other record must (ADR 0012, required per kind). */
const NO_VERSION_TOPIC = /^(cmd|audit)\./;
const ATTRIBUTES = Object.keys(EnvelopeSchema.properties);

export type HeaderRecord = Record<string, string>;

export type ReadHeadersResult =
  | { ok: true; envelope: Envelope }
  | { ok: false; missing: string[]; invalid: string[] };

/** The Kafka headers for an envelope: every attribute as `ce_<name>`, plus `content-type`. Unset optional attributes are left out. */
export function buildHeaders(envelope: Envelope): HeaderRecord {
  const record: HeaderRecord = { "content-type": "application/json" };
  for (const key of ATTRIBUTES) {
    const value = (envelope as Record<string, unknown>)[key];
    if (value !== undefined) record[`ce_${key}`] = String(value);
  }
  return record;
}

/** The `Map<Buffer, Buffer>` that `@platformatic/kafka` delivers on a consumed message. */
export function toKafkaHeaders(record: HeaderRecord): Map<Buffer, Buffer> {
  return new Map(Object.entries(record).map(([k, v]) => [Buffer.from(k), Buffer.from(v)]));
}

/**
 * Reads the envelope from consumed headers, validating it with the envelope schema. A header with no value is absent:
 * Debezium writes a null column as one, and the Kafka client delivers its value as `undefined`. `aggregateversion` is
 * required unless `topic` is a command or audit topic.
 */
export function readHeaders(headers: ReadonlyMap<Buffer, Buffer | null | undefined>, topic?: string): ReadHeadersResult {
  const raw: Record<string, string> = {};
  for (const [k, v] of headers) if (v != null) raw[k.toString("utf8")] = v.toString("utf8");

  const required = topic !== undefined && NO_VERSION_TOPIC.test(topic) ? REQUIRED : [...REQUIRED, "aggregateversion"];
  const missing = required.filter((key) => raw[`ce_${key}`] === undefined).map((key) => `ce_${key}`);
  if (missing.length > 0) return { ok: false, missing, invalid: [] };

  const candidate: Record<string, unknown> = {};
  for (const key of ATTRIBUTES) {
    const value = raw[`ce_${key}`];
    if (value !== undefined) candidate[key] = key === "aggregateversion" && /^[0-9]+$/.test(value) ? Number(value) : value;
  }
  if (!Value.Check(EnvelopeSchema, candidate)) {
    const invalid = [
      ...new Set(
        [...Value.Errors(EnvelopeSchema, candidate)].map((e) => {
          const key = e.instancePath.replace(/^\//, "") || (e.params as { requiredProperties?: string[] }).requiredProperties?.[0] || "";
          return `ce_${key}`;
        }),
      ),
    ];
    return { ok: false, missing: [], invalid };
  }
  return { ok: true, envelope: candidate as Envelope };
}
