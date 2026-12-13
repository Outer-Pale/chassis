import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { metrics, type MeterProvider } from "@opentelemetry/api";
import Type from "typebox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { REQUEST_DURATION, http, type RouteDeclaration } from "@outer-pale/chassis-http";
import { auth, authed } from "./helpers.js";

// 06-01 (OUT-329, OPS-01): every chassis service exports per-route request durations over OTLP.

interface Recorded {
  name: string;
  unit: string | undefined;
  value: number;
  attributes: Record<string, unknown>;
}
const recorded: Recorded[] = [];

beforeAll(() => {
  // A meter provider that keeps what the histogram records; the SDK is not loaded in this process.
  const provider = {
    getMeter: () => ({
      createHistogram: (name: string, opts?: { unit?: string }) => ({
        record: (value: number, attributes: Record<string, unknown> = {}) => void recorded.push({ name, unit: opts?.unit, value, attributes }),
      }),
    }),
  };
  metrics.setGlobalMeterProvider(provider as unknown as MeterProvider);
});
afterAll(() => metrics.disable());

const widget: RouteDeclaration = {
  method: "GET",
  path: "/v1/widgets/{id}",
  auth: "internal",
  callers: "person",
  idempotent: "optional",
  schema: { params: Type.Object({ id: Type.String() }), response: { 200: Type.Object({ ok: Type.Boolean() }) } },
  handler: () => ({ ok: true }),
};

describe("http.server.request.duration (06-01)", () => {
  it("records one sample per request with the route template, method and status, in seconds", async () => {
    recorded.length = 0;
    const app = await http({ routes: [widget], logger: createChassisLogger({ service: "t", write: () => undefined }), auth, lifecycle: createLifecycle() });
    try {
      expect((await app.inject({ method: "GET", url: "/v1/widgets/42", headers: authed })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/v1/widgets/43" })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: "/v1/nowhere/44", headers: authed })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
    expect(recorded.map((r) => [r.name, r.unit])).toEqual(Array(3).fill([REQUEST_DURATION, "s"]));
    expect(recorded.map((r) => r.attributes)).toEqual([
      { "http.request.method": "GET", "http.response.status_code": 200, "http.route": "/v1/widgets/:id" },
      { "http.request.method": "GET", "http.response.status_code": 401, "http.route": "/v1/widgets/:id" },
      { "http.request.method": "GET", "http.response.status_code": 404 },
    ]);
    for (const r of recorded) {
      expect(r.value).toBeGreaterThanOrEqual(0);
      expect(r.value).toBeLessThan(5);
    }
    expect(JSON.stringify(recorded)).not.toContain("/v1/widgets/42");
  });

  it("leaves out /livez and /readyz", async () => {
    recorded.length = 0;
    const lifecycle = createLifecycle();
    const app = await http({ routes: [widget], logger: createChassisLogger({ service: "t", write: () => undefined }), auth, lifecycle });
    lifecycle.markReady();
    try {
      expect((await app.inject({ method: "GET", url: "/livez" })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
    expect(recorded).toEqual([]);
  });

  it("records a request the client gave up on, with error.type aborted and no status", async () => {
    recorded.length = 0;
    // The client gives up 50 ms after the handler starts, so the server has held the request at least that long.
    let started!: () => void;
    const handling = new Promise<void>((resolve) => (started = resolve));
    const slow: RouteDeclaration = { ...widget, handler: async () => (started(), await new Promise((r) => setTimeout(r, 300)), { ok: true }) };
    const app = await http({ routes: [slow], logger: createChassisLogger({ service: "t", write: () => undefined }), auth, lifecycle: createLifecycle() });
    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const port = (app.server.address() as AddressInfo).port;
      await new Promise<void>((resolve) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: "/v1/widgets/42", headers: authed });
        req.on("error", () => resolve());
        req.end();
        void handling.then(() => setTimeout(() => req.destroy(), 50));
      });
      await new Promise((r) => setTimeout(r, 400));
    } finally {
      await app.close();
    }
    expect(recorded.map((r) => r.attributes)).toEqual([{ "http.request.method": "GET", "error.type": "aborted", "http.route": "/v1/widgets/:id" }]);
    expect(recorded[0]!.value).toBeGreaterThan(0.03);
  });
});

interface Point {
  attributes: { key: string; value: { stringValue?: string; intValue?: string | number } }[];
  count?: string | number;
}

describe("metrics reach an OTLP receiver through register (06-01, OPS-01)", () => {
  it("a service started with --import register exports the histogram with its service.name and route", async () => {
    const got: { service?: string; name: string; points: Point[] }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/v1/metrics") {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            resourceMetrics: {
              resource: { attributes: { key: string; value: { stringValue?: string } }[] };
              scopeMetrics: { metrics: { name: string; histogram?: { dataPoints: Point[] } }[] }[];
            }[];
          };
          for (const rm of body.resourceMetrics) {
            const service = rm.resource.attributes.find((a) => a.key === "service.name")?.value.stringValue;
            for (const sm of rm.scopeMetrics) for (const m of sm.metrics) got.push({ service, name: m.name, points: m.histogram?.dataPoints ?? [] });
          }
        }
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const fixture = new URL("./fixtures/metrics-svc.ts", import.meta.url).pathname;
      const env: NodeJS.ProcessEnv = { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: url, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json", OTEL_SERVICE_NAME: "metrics-svc", OTEL_TRACES_EXPORTER: "none" };
      // The default (no OTEL_METRICS_EXPORTER) is what a deployed service gets.
      delete env["OTEL_METRICS_EXPORTER"];
      const r = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
        const p = spawn("node", ["--import", "@outer-pale/chassis-core/register", fixture], { env, cwd: new URL("..", import.meta.url).pathname });
        let stderr = "";
        p.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
        p.on("close", (status) => resolve({ status, stderr }));
      });
      expect(r.status, r.stderr).toBe(0);
      const duration = got.find((m) => m.name === REQUEST_DURATION);
      expect(duration, `metrics received: ${got.map((m) => m.name).join(", ")}`).toBeDefined();
      expect(duration!.service).toBe("metrics-svc");
      const routes = duration!.points.map((p) => p.attributes.find((a) => a.key === "http.route")?.value.stringValue);
      expect(routes).toContain("/v1/widgets/:id");
    } finally {
      server.close();
    }
  }, 60_000);
});
