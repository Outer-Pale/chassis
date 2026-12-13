import { randomBytes } from "node:crypto";
import { trace } from "@opentelemetry/api";
import type { Attributes, Span, SpanContext, Tracer, TracerProvider } from "@opentelemetry/api";
import Type from "typebox";
import { describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { http, type RouteDeclaration } from "@outer-pale/chassis-http";
import { auth, authed } from "./helpers.js";

// The tenant mintInternalToken puts in the token by default.
const TENANT = "22222222-2222-4222-8222-222222222222";

/** A tracer provider that records the attributes of every span, registered before @fastify/otel starts one. */
const spans: { name: string; attributes: Attributes }[] = [];
const tracer = {
  startSpan(name: string): Span {
    const rec = { name, attributes: {} as Attributes };
    spans.push(rec);
    const sc: SpanContext = { traceId: randomBytes(16).toString("hex"), spanId: randomBytes(8).toString("hex"), traceFlags: 1 };
    const span: Span = Object.assign(Object.create(trace.wrapSpanContext(sc)) as Span, {
      isRecording: () => true,
      setAttribute: (k: string, v: unknown) => ((rec.attributes[k] = v as never), span),
      setAttributes: (a: Attributes) => (Object.assign(rec.attributes, a), span),
      setStatus: () => span,
      updateName: () => span,
      recordException: () => undefined,
      addEvent: () => span,
      end: () => undefined,
    });
    return span;
  },
} as unknown as Tracer;
trace.setGlobalTracerProvider({ getTracer: () => tracer } as TracerProvider);

const echo = Type.Object({ ok: Type.Boolean() });
const routes: RouteDeclaration[] = [
  {
    method: "GET",
    path: "/v1/things",
    auth: "internal",
    callers: "person",
    idempotent: "optional",
    schema: { response: { 200: echo } },
    handler: (request) => {
      request.log.info({ event: "test.handler" }, "in handler");
      return { ok: true };
    },
  },
  {
    method: "GET",
    path: "/v1/broken",
    auth: "internal",
    callers: "person",
    idempotent: "optional",
    schema: { response: { 200: echo } },
    handler: () => {
      throw new Error("boom");
    },
  },
];

async function build() {
  const lines: Record<string, unknown>[] = [];
  const logger = createChassisLogger({ service: "t", write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
  const app = await http({ routes, logger, auth, lifecycle: createLifecycle() });
  return { app, lines };
}

const byMsg = (lines: Record<string, unknown>[], msg: string) => lines.filter((l) => l["msg"] === msg);

describe("M19: tenant and correlation id on request lines and spans (ADR 0017, ADR 0021)", () => {
  it("lines after the token verifies carry the tenant and the incoming correlation id, and so does the span", async () => {
    const { app, lines } = await build();
    spans.length = 0;
    const res = await app.inject({ method: "GET", url: "/v1/things", headers: { ...authed, "x-chassis-correlation-id": "op-1" } });
    expect(res.statusCode).toBe(200);
    for (const msg of ["in handler", "request completed"]) {
      const [line] = byMsg(lines, msg);
      expect(line, msg).toMatchObject({ tenant: TENANT, correlation_id: "op-1" });
    }
    expect(spans.some((s) => s.attributes["tenant"] === TENANT && s.attributes["correlation_id"] === "op-1")).toBe(true);
    await app.close();
  });

  it("with no incoming correlation id, the request's own id names the operation", async () => {
    const { app, lines } = await build();
    const res = await app.inject({ method: "GET", url: "/v1/things", headers: authed });
    expect(res.statusCode).toBe(200);
    const [line] = byMsg(lines, "in handler");
    expect(line?.["tenant"]).toBe(TENANT);
    expect(line?.["correlation_id"]).toMatch(/^[0-9a-f]{32}$/);
    await app.close();
  });

  it("an exception report carries the request's correlation id, not its trace id", async () => {
    const { app, lines } = await build();
    const res = await app.inject({ method: "GET", url: "/v1/broken", headers: { ...authed, "x-chassis-correlation-id": "op-2" } });
    expect(res.statusCode).toBe(500);
    const [report] = lines.filter((l) => l["event"] === "chassis.http.unhandled_error");
    expect(report).toMatchObject({ correlation_id: "op-2", tenant: TENANT });
    await app.close();
  });
});
