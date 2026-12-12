import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Type from "typebox";
import { afterAll, describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle, loadConfig } from "@outer-pale/chassis-core";
import { mintInternalToken, startTestJwks, TEST_ISSUER } from "@outer-pale/chassis-testing";
import { AuthSettings, DEFAULT_AUTH_JWKS_URL, http, InternalTokenClaims, type RouteDeclaration } from "@outer-pale/chassis-http";
import { AUDIENCE, auth, authed, jwks } from "./helpers.js";

const callerBody = Type.Object({
  sub: Type.String(),
  tenant: Type.String(),
  client_id: Type.String(),
  frozen: Type.Boolean(),
});

const whoami: RouteDeclaration = {
  method: "GET",
  path: "/v1/whoami",
  auth: "internal",
  callers: "person",
  idempotent: "optional",
  schema: { response: { 200: callerBody } },
  handler: (request) => ({
    sub: request.caller.sub,
    tenant: request.caller.tenant,
    client_id: request.caller.client_id,
    frozen: Object.isFrozen(request.caller),
  }),
};

async function build(routes: RouteDeclaration[] = [whoami], over: Partial<Parameters<typeof http>[0]> = {}) {
  const lines: Record<string, unknown>[] = [];
  const logger = createChassisLogger({ service: AUDIENCE, write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
  const app = await http({ routes, logger, auth, lifecycle: createLifecycle(), ...over });
  return { app, lines };
}

afterAll(() => jwks.close());

describe("internal token verification, tracer (REQ-4.4, REQ-4.5)", () => {
  it("a minted token reaches the route as a frozen req.caller", async () => {
    const { app } = await build();
    const res = await app.inject({ method: "GET", url: "/v1/whoami", headers: authed });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      sub: "11111111-1111-4111-8111-111111111111",
      tenant: "22222222-2222-4222-8222-222222222222",
      client_id: "test-client",
      frozen: true,
    });
    expect(InternalTokenClaims.type).toBe("object");
    await app.close();
  });
});

const call = (app: Awaited<ReturnType<typeof build>>["app"], headers: Record<string, string>) =>
  app.inject({ method: "GET", url: "/v1/whoami", headers });
const withToken = (t: string, extra: Record<string, string> = {}) => ({ "x-chassis-internal-token": t, ...extra });

describe("the refusal table (REQ-4.4, IDN-02 service side)", () => {
  const cases: [string, () => Promise<Record<string, string>>][] = [
    ["no token", async () => ({})],
    ["typ JWT (an ID token)", async () => withToken(await mintInternalToken({ aud: AUDIENCE }, { jwks, typ: "JWT" }))],
    ["aud another service", async () => withToken(await mintInternalToken({}, { jwks, aud: "other-service" }))],
    ["HS256 signed with the public key", async () => withToken(await mintInternalToken({ aud: AUDIENCE }, { jwks, alg: "HS256" }))],
    ["no jti", async () => withToken(await mintInternalToken({ aud: AUDIENCE }, { jwks, omit: ["jti"] }))],
    ["expired", async () => withToken(await mintInternalToken({ aud: AUDIENCE }, { jwks, expiresIn: -120 }))],
    ["expired 10 s ago, beyond the 5 s clock tolerance (skeleton review)", async () => withToken(await mintInternalToken({ aud: AUDIENCE }, { jwks, expiresIn: -10 }))],
    ["wrong iss", async () => withToken(await mintInternalToken({ aud: AUDIENCE, iss: "http://elsewhere:8080" }, { jwks }))],
  ];
  for (const [name, headers] of cases) {
    it(`401: ${name}`, async () => {
      const { app } = await build();
      const res = await call(app, await headers());
      expect(res.statusCode).toBe(401);
      expect(res.json<{ code: string }>().code).toBe("unauthenticated");
      await app.close();
    });
  }

  it("a token without tenant, or with a tenant that is not a UUID, is refused", async () => {
    const { app } = await build();
    const bad = await mintInternalToken({ aud: AUDIENCE, tenant: "acme" }, { jwks });
    expect((await call(app, withToken(bad))).statusCode).toBe(401);
    const none = await mintInternalToken({ aud: AUDIENCE }, { jwks, omit: ["tenant"] });
    expect((await call(app, withToken(none))).statusCode).toBe(401);
    await app.close();
  });

  it("a forged x-user-id never changes who the caller is", async () => {
    const { app } = await build();
    const res = await call(app, { ...authed, "x-user-id": "attacker", "x-chassis-caller": "attacker" });
    expect(res.json<{ sub: string }>().sub).toBe("11111111-1111-4111-8111-111111111111");
    await app.close();
  });

  it("a caller cannot be changed: assignment throws in strict mode", async () => {
    let thrown: unknown;
    const route: RouteDeclaration = {
      ...whoami,
      handler: (request) => {
        try {
          (request.caller as { sub: string }).sub = "other";
        } catch (e) {
          thrown = e;
        }
        return { sub: request.caller.sub, tenant: request.caller.tenant, client_id: request.caller.client_id, frozen: true };
      },
    };
    const { app } = await build([route]);
    await call(app, authed);
    expect(thrown).toBeInstanceOf(TypeError);
    await app.close();
  });

  it("x-chassis-correlation-id and x-chassis-budget-ms are read only after the token verified", async () => {
    let seen: { correlationId?: string; budgetMs?: number } | undefined;
    const route: RouteDeclaration = {
      ...whoami,
      handler: (request) => {
        seen = { ...(request.correlationId === undefined ? {} : { correlationId: request.correlationId }), ...(request.budgetMs === undefined ? {} : { budgetMs: request.budgetMs }) };
        return { sub: "", tenant: "", client_id: "", frozen: true };
      },
    };
    const { app, lines } = await build([route]);
    const rejected = await call(app, { "x-chassis-correlation-id": "forged-id", "x-chassis-budget-ms": "5000" });
    expect(rejected.statusCode).toBe(401);
    expect(seen).toBeUndefined();
    expect(JSON.stringify(lines)).not.toContain("forged-id");
    const accepted = await call(app, { ...authed, "x-chassis-correlation-id": "corr-1", "x-chassis-budget-ms": "5000" });
    expect(accepted.statusCode).toBe(200);
    expect(seen).toEqual({ correlationId: "corr-1", budgetMs: 5000 });
    await app.close();
  });

  it("/readyz and /livez need no token; the no-token 401 holds with any environment variables set", async () => {
    const keys = ["CHASSIS_AUTH_DISABLED", "AUTH_DISABLED", "DISABLE_AUTH", "SKIP_AUTH", "NODE_ENV", "CHASSIS_DEV"];
    const before = keys.map((k) => process.env[k]);
    for (const k of keys) process.env[k] = k === "NODE_ENV" ? "development" : "true";
    try {
      const { app } = await build();
      expect((await app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(503);
      expect((await app.inject({ method: "GET", url: "/livez" })).statusCode).toBe(200);
      expect((await call(app, {})).statusCode).toBe(401);
      await app.close();
    } finally {
      keys.forEach((k, i) => {
        const v = before[i];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      });
    }
  });

  it("a closed JWKS port gives 503 with retryable true", async () => {
    const probe = createServer().listen(0, "127.0.0.1");
    await new Promise((r) => probe.once("listening", r));
    const { port } = probe.address() as AddressInfo;
    await new Promise((r) => probe.close(r));
    const { app } = await build([whoami], { auth: { ...auth, jwksUrl: `http://127.0.0.1:${port}/jwks.json` } });
    const res = await call(app, authed);
    expect(res.statusCode).toBe(503);
    const body = res.json<{ retryable: boolean }>();
    expect(body.retryable).toBe(true);
    await app.close();
  });

  it("a route declared public: true is refused at registration", async () => {
    await expect(build([{ ...whoami, public: true } as RouteDeclaration])).rejects.toThrow(/public routes are refused/);
  });

  it("Authorization, Cookie and the token never appear in a log line", async () => {
    const { app, lines } = await build();
    const boom: RouteDeclaration = {
      ...whoami,
      path: "/v1/boom",
      handler: () => {
        throw new Error("x");
      },
    };
    const both = await build([whoami, boom]);
    for (const [a, l] of [[app, lines], [both.app, both.lines]] as const) {
      await call(a, { ...authed, authorization: "Bearer secret-bearer-1", cookie: "session=secret-cookie-1" });
      await a.inject({ method: "GET", url: "/v1/boom", headers: { ...authed, authorization: "Bearer secret-bearer-1", cookie: "session=secret-cookie-1" } });
      await a.inject({ method: "GET", url: "/v1/whoami", headers: { authorization: "Bearer secret-bearer-1", cookie: "session=secret-cookie-1" } });
      const text = JSON.stringify(l);
      expect(text).not.toContain("secret-bearer-1");
      expect(text).not.toContain("secret-cookie-1");
      expect(text).not.toContain(authed["x-chassis-internal-token"]);
      await a.close();
    }
  });
});

describe("the JWKS URL and issuer come from configuration (REQ-4.6, D-06)", () => {
  const settings = (env: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "chassis-auth-"));
    const file = join(dir, "config.yaml");
    writeFileSync(file, "{}\n");
    return loadConfig({ schema: Type.Object({ auth: AuthSettings }), file, env }).settings.auth;
  };

  it("with no override the resolved settings are edge-auth's address", () => {
    expect(settings({})).toEqual({ issuer: TEST_ISSUER, jwksUrl: DEFAULT_AUTH_JWKS_URL });
    expect(DEFAULT_AUTH_JWKS_URL).toBe("http://edge-auth:8080/.well-known/jwks.json");
  });

  it("AUTH__ISSUER and AUTH__JWKS_URL set the keys, and the service fetches keys from that URL", async () => {
    const other = await startTestJwks();
    const resolved = settings({ AUTH__ISSUER: "http://issuer.test", AUTH__JWKS_URL: other.url });
    expect(resolved).toEqual({ issuer: "http://issuer.test", jwksUrl: other.url });
    const { app } = await build([whoami], { auth: { audience: AUDIENCE, ...resolved } });
    const t = await mintInternalToken({ aud: AUDIENCE, iss: "http://issuer.test" }, { jwks: other });
    expect(other.requests).toHaveLength(0);
    expect((await call(app, withToken(t))).statusCode).toBe(200);
    expect(other.requests).toEqual(["/.well-known/jwks.json"]);
    // The old default issuer is no longer accepted.
    const stale = await mintInternalToken({ aud: AUDIENCE }, { jwks: other });
    expect((await call(app, withToken(stale))).statusCode).toBe(401);
    await app.close();
    await other.close();
  });
});
