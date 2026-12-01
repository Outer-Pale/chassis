import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";

const fixture = new URL("./fixtures/startup.ts", import.meta.url).pathname;
const register = new URL("../dist/telemetry/register.js", import.meta.url).pathname;

interface Span {
  name: string;
  traceId: string;
}

// An in-process OTLP/HTTP receiver. The plan named a Collector container; this
// repository's CI and the cloud dev environment both run it without Docker.
async function receive(): Promise<{ url: string; spans: Span[]; services: string[]; close: () => void }> {
  const spans: Span[] = [];
  const services: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/v1/traces") {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          resourceSpans: {
            resource: { attributes: { key: string; value: { stringValue?: string } }[] };
            scopeSpans: { spans: Span[] }[];
          }[];
        };
        for (const rs of body.resourceSpans) {
          for (const a of rs.resource.attributes) {
            if (a.key === "service.name" && a.value.stringValue) services.push(a.value.stringValue);
          }
          for (const ss of rs.scopeSpans) spans.push(...ss.spans);
        }
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, spans, services, close: () => server.close() };
}

describe("telemetry through --import (REQ-3.10)", () => {
  it("a .ts process on Node 26 sends chassis.startup over OTLP and its log and report carry the trace id", async () => {
    const rx = await receive();
    try {
      const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        // spawn, not spawnSync: a blocked event loop could not answer the receiver.
        {
          const p = spawn("node", ["--import", register, fixture], {
            env: {
              ...process.env,
              OTEL_EXPORTER_OTLP_ENDPOINT: rx.url,
              OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
              OTEL_SERVICE_NAME: "fixture-svc",
              OTEL_METRICS_EXPORTER: "none",
            },
          });
          let stdout = "";
          let stderr = "";
          p.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
          p.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
          p.on("close", (status) => resolve({ status, stdout, stderr }));
        }
      });
      expect(r.status, r.stderr).toBe(0);
      const startup = rx.spans.find((s) => s.name === "chassis.startup");
      expect(startup, "receiver got chassis.startup").toBeDefined();
      expect(rx.services).toContain("fixture-svc");
      const lines = r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(line["trace_id"]).toBe(startup!.traceId);
        expect(line["span_id"]).toMatch(/^[0-9a-f]{16}$/);
      }
      expect(lines.map((l) => l["event"])).toEqual(["fixture.started", "fixture.failure"]);
    } finally {
      rx.close();
    }
  });
});
