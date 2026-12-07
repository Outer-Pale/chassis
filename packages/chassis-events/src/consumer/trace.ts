import { ROOT_CONTEXT, SpanKind, SpanStatusCode, context, trace } from "@opentelemetry/api";
import type { SpanContext } from "@opentelemetry/api";
import type { RawRecord } from "./loop.js";

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** The remote span context named by a `ce_traceparent` value (W3C trace context), or undefined when it is absent or malformed. */
function parentOf(traceparent: string | undefined): SpanContext | undefined {
  const m = traceparent === undefined ? null : TRACEPARENT.exec(traceparent);
  if (m === null) return undefined;
  const [, traceId, spanId, flags] = m;
  if (/^0+$/.test(traceId!) || /^0+$/.test(spanId!)) return undefined;
  return { traceId: traceId!, spanId: spanId!, traceFlags: parseInt(flags!, 16), isRemote: true };
}

function headerOf(record: RawRecord, name: string): string | undefined {
  for (const [k, v] of record.headers) if (k.toString("utf8") === name) return v?.toString("utf8");
  return undefined;
}

/**
 * Runs `fn` inside a consumer span named `<subscriber> process`, a child of the producer's span named by the record's
 * `ce_traceparent` (E7-C-15, ADR 0016). A record without a usable traceparent starts a new root span. The span is the
 * active one while `fn` runs, so events the handler publishes carry the same trace. Ids and codes only, no payload.
 */
export async function withRecordSpan<T>(subscriber: string, record: RawRecord, fn: () => Promise<T>): Promise<T> {
  const parent = parentOf(headerOf(record, "ce_traceparent"));
  const base = parent === undefined ? ROOT_CONTEXT : trace.setSpanContext(ROOT_CONTEXT, parent);
  const span = trace.getTracer("@outer-pale/chassis-events").startSpan(
    `${subscriber} process`,
    {
      kind: SpanKind.CONSUMER,
      attributes: {
        "messaging.system": "kafka",
        "messaging.destination.name": record.topic,
        "messaging.destination.partition.id": String(record.partition),
        "messaging.kafka.offset": Number(record.offset),
        "messaging.consumer.group.name": subscriber,
        "ce_type": headerOf(record, "ce_type") ?? "",
      },
    },
    base,
  );
  try {
    return await context.with(trace.setSpan(base, span), fn);
  } catch (error) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    span.end();
  }
}
