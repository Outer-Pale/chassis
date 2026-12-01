import { createServer } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { createOutbound, serviceTokens } from "@outer-pale/chassis-core";
import type { Outbound, OutboundSettingsType, ServiceTokens } from "@outer-pale/chassis-core";
import { INTERNAL_TOKEN_HEADER } from "@outer-pale/chassis-http";

export interface StubCall {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: unknown;
  /** `Date.now()` when the request arrived. */
  readonly at: number;
}

export type PermissionsMode = "ok" | "503" | "hang";

/** How the stub permissions answers `/v1/revokes`. */
export type RevokeMode = "ok" | "503" | "403";

/** A stub edge-auth (service tokens) and a stub permissions (`/v1/grants`, `/v1/revokes`) on node:http, sharing one call log. */
export interface GrantStubs {
  readonly calls: StubCall[];
  mode: PermissionsMode;
  revokeMode: RevokeMode;
  readonly edgeAuthUrl: string;
  readonly permissionsUrl: string;
  /** Hook run when permissions gets a grant it answers 204 to (the CI tests write the tuple into a fake OpenFGA here). */
  onGrant?: (body: Record<string, unknown>) => void;
  /** Hook run when permissions gets a revoke it answers 204 to. */
  onRevoke?: (body: Record<string, unknown>) => void | Promise<void>;
  stop(): Promise<void>;
}

export const TOKEN = "stub-service-token";

async function listen(handle: (call: StubCall, respond: (status: number, body?: unknown) => void) => void): Promise<{ url: string; stop(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body: unknown = text === "" ? undefined : text;
      try {
        body = JSON.parse(text);
      } catch {
        // keep the raw text
      }
      handle({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body, at: Date.now() }, (status, out) => {
        res.writeHead(status, out === undefined ? {} : { "content-type": "application/json" });
        res.end(out === undefined ? undefined : JSON.stringify(out));
      });
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stop: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function startGrantStubs(): Promise<GrantStubs> {
  const calls: StubCall[] = [];
  const stubs: {
    mode: PermissionsMode;
    revokeMode: RevokeMode;
    onGrant?: (body: Record<string, unknown>) => void;
    onRevoke?: (body: Record<string, unknown>) => void | Promise<void>;
  } = { mode: "ok", revokeMode: "ok" };
  const edge = await listen((call, respond) => {
    calls.push(call);
    if (call.method === "POST" && call.path === "/v1/service-tokens") respond(200, { access_token: TOKEN, expires_in: 60 });
    else respond(404);
  });
  const permissions = await listen((call, respond) => {
    calls.push(call);
    // As chassis-http on permissions: the internal token is read from x-chassis-internal-token only, so a Bearer header is a 401.
    if (call.headers[INTERNAL_TOKEN_HEADER] !== TOKEN || call.headers.authorization !== undefined) {
      return respond(401, { type: "about:blank", status: 401, code: "unauthorized", retryable: false });
    }
    if (call.method === "POST" && call.path === "/v1/revokes") {
      if (stubs.revokeMode === "503") return respond(503, { type: "about:blank", status: 503, code: "unavailable", retryable: true });
      if (stubs.revokeMode === "403") return respond(403, { type: "about:blank", status: 403, code: "forbidden", retryable: false });
      return void Promise.resolve(stubs.onRevoke?.(call.body as Record<string, unknown>)).then(() => respond(204));
    }
    if (call.method !== "POST" || call.path !== "/v1/grants") return respond(404);
    if (stubs.mode === "hang") return;
    if (stubs.mode === "503") return respond(503, { type: "about:blank", status: 503, code: "unavailable", retryable: true });
    stubs.onGrant?.(call.body as Record<string, unknown>);
    respond(204);
  });
  return Object.assign(stubs, {
    calls,
    edgeAuthUrl: edge.url,
    permissionsUrl: permissions.url,
    stop: async () => {
      await Promise.all([edge.stop(), permissions.stop()]);
    },
  });
}

const target = { breaker: { threshold: 0.5, windowMs: 10_000, minimumRps: 2, halfOpenAfterMs: 5_000 }, bulkhead: 32, retries: 0 };
export const outboundSettings: OutboundSettingsType = { default: target, openfga: target, permissions: target, edgeAuth: target };

/** An outbound client with `edgeAuth` and `permissions` targets on the stubs (plus `openfga` when given), and its token source. */
export function grantClients(stubs: GrantStubs, openfgaUrl?: string): { outbound: Outbound; tokens: ServiceTokens } {
  const outbound = createOutbound({
    targets: { edgeAuth: { url: stubs.edgeAuthUrl }, permissions: { url: stubs.permissionsUrl }, ...(openfgaUrl === undefined ? {} : { openfga: { url: openfgaUrl } }) },
    settings: outboundSettings,
    report: () => {},
  });
  return { outbound, tokens: serviceTokens({ outbound, service: "sample", secret: "s3cret" }) };
}

/** A logger that keeps each warn line. */
export function memoryLogger(): { lines: { fields: Record<string, unknown>; message: string }[]; warn(fields: Record<string, unknown>, message: string): void } {
  const lines: { fields: Record<string, unknown>; message: string }[] = [];
  return { lines, warn: (fields, message) => lines.push({ fields, message }) };
}
