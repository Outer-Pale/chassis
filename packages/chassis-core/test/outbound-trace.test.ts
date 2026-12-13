import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { Attributes, Span, SpanContext, SpanOptions, Tracer, TracerProvider } from "@opentelemetry/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UpstreamError, createOutbound } from "../src/index.js";

interface Recorded {
  name: string;
  kind: SpanKind | undefined;
  context: SpanContext;
  attributes: Attributes;
  status: number | undefined;
  ended: boolean;
}

/** A tracer provider that records every span it starts. */
const spans: Recorded[] = [];
const tracer = {
  startSpan(name: string, options?: SpanOptions): Span {
    const sc: SpanContext = { traceId: randomBytes(16).toString("hex"), spanId: randomBytes(8).toString("hex"), traceFlags: 1 };
    const rec: Recorded = { name, kind: options?.kind, context: sc, attributes: { ...options?.attributes }, status: undefined, ended: false };
    spans.push(rec);
    const span: Span = Object.assign(Object.create(trace.wrapSpanContext(sc)) as Span, {
      isRecording: () => true,
      setAttribute: (k: string, v: unknown) => ((rec.attributes[k] = v as never), span),
      setStatus: (s: { code: number }) => ((rec.status = s.code), span),
      end: () => void (rec.ended = true),
    });
    return span;
  },
} as unknown as Tracer;
trace.setGlobalTracerProvider({ getTracer: () => tracer } as TracerProvider);

let server: Server;
let url: string;
const seen: (string | undefined)[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req.headers["traceparent"] as string | undefined);
    res.writeHead(req.url === "/down" ? 503 : 201).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("M18: the outbound client carries the trace (OPS-01, ADR 0016)", () => {
  it("each call is one client span, and the target receives a traceparent naming it", async () => {
    const outbound = createOutbound({ targets: { peer: { url } }, report: () => {} });
    spans.length = 0;
    seen.length = 0;
    try {
      const res = await outbound.request("peer", { method: "POST", path: "/v1/grants?x=1", body: "{}", remainingMs: 1500 });
      expect(res.status).toBe(201);
    } finally {
      await outbound.close();
    }
    const client = spans.filter((s) => s.kind === SpanKind.CLIENT);
    expect(client).toHaveLength(1);
    const [span] = client;
    expect(span).toMatchObject({ name: "POST peer", ended: true });
    expect(span!.attributes).toMatchObject({ "http.request.method": "POST", "server.address": "peer", "url.path": "/v1/grants", "http.response.status_code": 201 });
    expect(seen).toEqual([`00-${span!.context.traceId}-${span!.context.spanId}-01`]);
  });

  it("a failed call marks its span as an error and still ends it", async () => {
    const outbound = createOutbound({ targets: { peer: { url } }, report: () => {} });
    spans.length = 0;
    try {
      await expect(outbound.request("peer", { method: "POST", path: "/down", remainingMs: 1500 })).rejects.toBeInstanceOf(UpstreamError);
    } finally {
      await outbound.close();
    }
    const [span] = spans.filter((s) => s.kind === SpanKind.CLIENT);
    expect(span).toMatchObject({ status: SpanStatusCode.ERROR, ended: true });
  });
});
