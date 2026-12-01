import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { context, trace } from "@opentelemetry/api";
import type { Span, SpanContext, SpanOptions, Tracer, TracerProvider } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import { startTestKafka, startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestKafka, TestPostgres } from "@outer-pale/chassis-testing";
import { buildHeaders, toKafkaHeaders } from "../src/headers.js";
import type { RawRecord } from "../src/consumer/loop.js";
import { subscribeWith } from "../src/consumer/subscribe.js";
import type { Subscription } from "../src/consumer/subscribe.js";
import { withRecordSpan } from "../src/consumer/trace.js";
import { manualClock } from "./helpers/clock.js";
import { makeEnvelope, produce } from "./helpers/produce.js";

interface Recorded {
  name: string;
  parent: SpanContext | undefined;
  context: SpanContext;
  attributes: Record<string, unknown>;
  kind: number | undefined;
  ended: boolean;
  status: number | undefined;
}

/** A tracer that records every span it starts; ids are random, the trace id is the parent's when there is one. */
const spans: Recorded[] = [];
const tracer = {
  startSpan(name: string, options: SpanOptions | undefined, ctx = context.active()): Span {
    const parent = trace.getSpanContext(ctx);
    const sc: SpanContext = { traceId: parent?.traceId ?? randomBytes(16).toString("hex"), spanId: randomBytes(8).toString("hex"), traceFlags: 1 };
    const rec: Recorded = { name, parent, context: sc, attributes: { ...options?.attributes }, kind: options?.kind, ended: false, status: undefined };
    spans.push(rec);
    return Object.assign(Object.create(trace.wrapSpanContext(sc)) as Span, {
      end: () => void (rec.ended = true),
      setStatus: (s: { code: number }) => void (rec.status = s.code),
    });
  },
} as unknown as Tracer;
const provider: TracerProvider = { getTracer: () => tracer };

const PRODUCER = { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331" };
const traceparent = `00-${PRODUCER.traceId}-${PRODUCER.spanId}-01`;

function raw(headers: Record<string, string>): RawRecord {
  return { topic: "ev.sample.example", partition: 0, offset: 7n, headers: toKafkaHeaders(headers), commit: () => undefined };
}

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
});

describe("record span", () => {
  it("trace-continues-across-kafka: the handler span is a child of the producer span", async () => {
    spans.length = 0;
    let inside: SpanContext | undefined;
    await withRecordSpan("sample.sub", raw({ ce_type: "sample.example.created.v1", ce_traceparent: traceparent }), async () => {
      inside = trace.getSpanContext(context.active());
    });
    const [rec] = spans;
    expect(rec?.name).toBe("sample.sub process");
    expect(rec?.parent).toMatchObject({ traceId: PRODUCER.traceId, spanId: PRODUCER.spanId, isRemote: true });
    expect(rec?.context.traceId).toBe(PRODUCER.traceId);
    expect(inside?.spanId).toBe(rec?.context.spanId);
    expect(rec?.attributes).toMatchObject({ "messaging.destination.name": "ev.sample.example", "messaging.kafka.offset": 7, ce_type: "sample.example.created.v1" });
    expect(rec?.ended).toBe(true);
  });

  it("no traceparent: a new root span, and the work still runs", async () => {
    spans.length = 0;
    const out = await withRecordSpan("sample.sub", raw({ ce_type: "t" }), async () => "done");
    expect(out).toBe("done");
    expect(spans).toHaveLength(1);
    expect(spans[0]?.parent).toBeUndefined();
    expect(spans[0]?.context.traceId).not.toBe(PRODUCER.traceId);
  });

  it("a malformed traceparent is ignored the same way", async () => {
    spans.length = 0;
    await withRecordSpan("sample.sub", raw({ ce_type: "t", ce_traceparent: "garbage" }), async () => undefined);
    expect(spans[0]?.parent).toBeUndefined();
  });

  it("a failing record marks the span as an error, ends it and rethrows", async () => {
    spans.length = 0;
    await expect(withRecordSpan("sample.sub", raw({ ce_type: "t" }), () => Promise.reject(new Error("held")))).rejects.toThrow("held");
    expect(spans[0]).toMatchObject({ ended: true, status: 2 });
  });
});

describe("record span on a real Kafka (CI)", () => {
  let pg: TestPostgres;
  let kafka: TestKafka;
  let db: Db;
  let dir: string;
  let schemasDir: string;
  let sub: Subscription | undefined;

  beforeAll(async () => {
    [pg, kafka] = await Promise.all([startTestPostgres({ services: ["sample"] }), startTestKafka()]);
    dir = mkdtempSync(join(tmpdir(), "trace-"));
    schemasDir = mkdtempSync(join(tmpdir(), "trace-schemas-"));
    mkdirSync(join(dir, "migrations"));
    const settings = { host: pg.host, port: pg.port, poolMax: 4, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
    await migrate({ service: "sample", settings, password: pg.password, serviceDir: dir });
    db = createDb({ service: "sample", settings, password: pg.password });
  }, 300_000);

  afterAll(async () => {
    await sub?.stop();
    await db?.destroy();
    await Promise.all([pg?.stop(), kafka?.stop()]);
    for (const d of [dir, schemasDir]) if (d) rmSync(d, { recursive: true, force: true });
  }, 120_000);

  it("trace-continues-across-kafka: a produced record's handler runs in the producer's trace", async () => {
    const type = "sample.trace.created.v1";
    mkdirSync(join(schemasDir, type));
    writeFileSync(join(schemasDir, type, "1.json"), JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" }));
    await kafka.createTopic("ev.sample.trace", 1);
    spans.length = 0;
    const seen: SpanContext[] = [];
    const tenant = randomUUID();
    sub = subscribeWith(
      {
        db,
        subscriber: "sample.trace",
        topics: ["ev.sample.trace"],
        handlers: [{ topic: "ev.sample.trace", type, schemas: schemasDir, handle: async () => void seen.push(trace.getSpanContext(context.active())!) }],
        kafka: { brokers: [kafka.bootstrap] },
        retryDelayMs: 50,
        retries: { clock: manualClock() },
      },
      {},
    );
    await sub.start();
    const envelope = makeEnvelope({ type, tenantid: tenant, traceparent });
    expect(buildHeaders(envelope)["ce_traceparent"]).toBe(traceparent);
    await produce(kafka.bootstrap, "ev.sample.trace", [{ envelope }]);
    const end = Date.now() + 60_000;
    while (seen.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 250));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.traceId).toBe(PRODUCER.traceId);
    const consumer = spans.find((s) => s.name === "sample.trace process");
    expect(consumer?.parent?.spanId).toBe(PRODUCER.spanId);
    expect(seen[0]?.spanId).toBe(consumer?.context.spanId);
  }, 300_000);
});
