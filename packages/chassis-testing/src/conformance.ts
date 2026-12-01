import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestJwks, type TestJwks } from "./jwks.js";
import { mintInternalToken } from "./minter.js";

/** The part of a Fastify instance the suite uses. */
export interface InjectableService {
  inject(options: { method: string; url: string; headers?: Record<string, string>; payload?: unknown }): Promise<{
    statusCode: number;
    headers: Record<string, unknown>;
    body: string;
  }>;
  close(): Promise<unknown>;
}

/** The service under test. */
export interface ConformanceService {
  /** The service name, used in the suite's title. */
  name: string;
  /** What internal tokens are addressed to: the service's own name. Defaults to `name`. */
  audience?: string;
  /**
   * Builds the service's Fastify instance (from `http()`) so that it verifies tokens against
   * `jwks.url`, with the issuer and audience it uses in production. The suite closes it.
   */
  build(jwks: TestJwks): Promise<InjectableService>;
}

/** A route that exists in the service and answers a valid token with a non-error status. */
export interface ConformanceRoute {
  method: string;
  /** A concrete URL, with path parameters filled in. */
  url: string;
  payload?: unknown;
}

export interface ConformanceOptions {
  routes: readonly ConformanceRoute[];
}

/** Every Problem `type` starts with this (D-09). Written out here on purpose: a changed base fails the suite. */
const PROBLEM_TYPE_BASE = "https://outer-pale.github.io/set-piece-project/problems/";
const TOKEN_HEADER = "x-chassis-internal-token";

/**
 * Registers the conformance checks as Vitest tests (ADR 0026, conformance layer), named so the run log
 * names each one: `identity: forged header ignored`, `identity: ID token refused`,
 * `identity: wrong aud refused`, `identity: HS256 refused`, `problem: shape`, `deadline: 504`.
 * Every check runs against every route in `options.routes`. Call it at the top level of a test file.
 */
export function conformance(service: ConformanceService, options: ConformanceOptions): void {
  const audience = service.audience ?? service.name;
  let jwks: TestJwks;
  let app: InjectableService;

  const call = (route: ConformanceRoute, headers: Record<string, string>) =>
    app.inject({
      method: route.method,
      url: route.url,
      headers,
      ...(route.payload === undefined ? {} : { payload: route.payload }),
    });
  const valid = () => mintInternalToken({ aud: audience }, { jwks });

  describe(`conformance: ${service.name}`, () => {
    beforeAll(async () => {
      expect(options.routes.length, "conformance needs at least one route").toBeGreaterThan(0);
      jwks = await startTestJwks();
      app = await service.build(jwks);
    });
    afterAll(async () => {
      await app.close();
      await jwks.close();
    });

    it("identity: forged header ignored", async () => {
      const forged = { "x-user-id": "forged-user", "x-tenant-id": "forged-tenant", "x-forwarded-user": "forged-user" };
      const token = await valid();
      for (const route of options.routes) {
        // Identity headers alone never authenticate.
        expect((await call(route, forged)).statusCode, `${route.method} ${route.url} without a token`).toBe(401);
        // With a valid token the forged headers change nothing.
        const plain = await call(route, { [TOKEN_HEADER]: token });
        const withForged = await call(route, { [TOKEN_HEADER]: token, ...forged });
        expect(plain.statusCode, `${route.method} ${route.url} with a valid token`).toBeLessThan(400);
        expect(withForged.statusCode, `${route.method} ${route.url} with forged headers`).toBe(plain.statusCode);
      }
    });

    it("identity: ID token refused", async () => {
      const token = await mintInternalToken({ aud: audience }, { jwks, typ: "JWT" });
      for (const route of options.routes) expect((await call(route, { [TOKEN_HEADER]: token })).statusCode).toBe(401);
    });

    it("identity: wrong aud refused", async () => {
      const token = await mintInternalToken({}, { jwks, aud: `not-${audience}` });
      for (const route of options.routes) expect((await call(route, { [TOKEN_HEADER]: token })).statusCode).toBe(401);
    });

    it("identity: HS256 refused", async () => {
      const token = await mintInternalToken({ aud: audience }, { jwks, alg: "HS256" });
      for (const route of options.routes) expect((await call(route, { [TOKEN_HEADER]: token })).statusCode).toBe(401);
    });

    it("problem: shape", async () => {
      for (const route of options.routes) {
        const res = await call(route, {});
        expect(res.statusCode).toBe(401);
        expect(String(res.headers["content-type"])).toContain("application/problem+json");
        const body = JSON.parse(res.body) as Record<string, unknown>;
        expect(Object.keys(body).sort().filter((k) => !["detail", "instance", "errors"].includes(k))).toEqual([
          "code",
          "retryable",
          "status",
          "title",
          "type",
        ]);
        expect(body["status"]).toBe(401);
        expect(typeof body["title"]).toBe("string");
        expect(typeof body["code"]).toBe("string");
        expect(typeof body["retryable"]).toBe("boolean");
        expect(body["type"]).toBe(`${PROBLEM_TYPE_BASE}${String(body["code"])}`);
        expect(body).not.toHaveProperty("tenant");
      }
    });

    it("deadline: 504", async () => {
      const token = await valid();
      for (const route of options.routes) {
        const res = await call(route, { [TOKEN_HEADER]: token, "x-chassis-budget-ms": "0" });
        expect(res.statusCode, `${route.method} ${route.url}`).toBe(504);
        expect(JSON.parse(res.body)).toMatchObject({ code: "deadline-exceeded", status: 504 });
      }
    });
  });
}
