import { afterAll, beforeAll, describe, expect, it as vitestIt } from "vitest";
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
  /** `none-internal` marks a route of edge-auth that takes no token; its token checks are skipped with a stated reason. */
  auth?: "internal" | "none-internal";
}

export interface ConformanceOptions {
  routes: readonly ConformanceRoute[];
}

/** Every Problem `type` starts with this (D-09). Written out here on purpose: a changed base fails the suite. */
const PROBLEM_TYPE_BASE = "https://outer-pale.github.io/set-piece-project/problems/";
const TOKEN_HEADER = "x-chassis-internal-token";

/** Why the token checks do not run on a `none-internal` route (REQ-5.12). Appears in the name of each skipped check. */
export const NONE_INTERNAL_SKIP_REASON = "none-internal routes have no token to refuse (REQ-5.12)";

/**
 * Registers the conformance checks as Vitest tests (ADR 0026, conformance layer), named so the run log
 * names each one: `identity: forged header ignored`, `identity: ID token refused`,
 * `identity: wrong aud refused`, `identity: HS256 refused`, `problem: shape`, `deadline: 504`.
 * Every check runs against every route in `options.routes` except those marked `auth: "none-internal"`, which are skipped with a stated reason. Call it at the top level of a test file.
 */
export function conformance(service: ConformanceService, options: ConformanceOptions): void {
  const audience = service.audience ?? service.name;
  const skipped = options.routes.filter((r) => r.auth === "none-internal");
  const routes = options.routes.filter((r) => r.auth !== "none-internal");
  // With no token routes at all, every check is registered as skipped, with the reason in its name.
  const it: typeof vitestIt = routes.length > 0 ? vitestIt : (((name: string) => vitestIt.skip(`${name} (skipped: ${NONE_INTERNAL_SKIP_REASON})`)) as unknown as typeof vitestIt);
  let jwks: TestJwks | undefined;
  let app: InjectableService | undefined;

  const call = (route: ConformanceRoute, headers: Record<string, string>) =>
    theApp().inject({
      method: route.method,
      url: route.url,
      headers,
      ...(route.payload === undefined ? {} : { payload: route.payload }),
    });
  const theJwks = (): TestJwks => {
    if (jwks === undefined) throw new Error("conformance: the service was not built");
    return jwks;
  };
  const theApp = (): InjectableService => {
    if (app === undefined) throw new Error("conformance: the service was not built");
    return app;
  };
  const valid = () => mintInternalToken({ aud: audience }, { jwks: theJwks() });

  describe(`conformance: ${service.name}`, () => {
    beforeAll(async () => {
      expect(options.routes.length, "conformance needs at least one route").toBeGreaterThan(0);
      if (routes.length === 0) return;
      jwks = await startTestJwks();
      app = await service.build(jwks);
    });
    afterAll(async () => {
      await app?.close();
      await jwks?.close();
    });

    if (skipped.length > 0 && routes.length > 0) {
      vitestIt.skip(`identity: ${skipped.length} none-internal route(s) not checked (skipped: ${NONE_INTERNAL_SKIP_REASON})`, () => undefined);
    }

    it("identity: forged header ignored", async () => {
      const forged = { "x-user-id": "forged-user", "x-tenant-id": "forged-tenant", "x-forwarded-user": "forged-user" };
      const token = await valid();
      for (const route of routes) {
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
      const token = await mintInternalToken({ aud: audience }, { jwks: theJwks(), typ: "JWT" });
      for (const route of routes) expect((await call(route, { [TOKEN_HEADER]: token })).statusCode).toBe(401);
    });

    it("identity: wrong aud refused", async () => {
      const token = await mintInternalToken({}, { jwks: theJwks(), aud: `not-${audience}` });
      for (const route of routes) expect((await call(route, { [TOKEN_HEADER]: token })).statusCode).toBe(401);
    });

    it("identity: HS256 refused", async () => {
      const token = await mintInternalToken({ aud: audience }, { jwks: theJwks(), alg: "HS256" });
      for (const route of routes) expect((await call(route, { [TOKEN_HEADER]: token })).statusCode).toBe(401);
    });

    it("problem: shape", async () => {
      for (const route of routes) {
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
      for (const route of routes) {
        const res = await call(route, { [TOKEN_HEADER]: token, "x-chassis-budget-ms": "0" });
        expect(res.statusCode, `${route.method} ${route.url}`).toBe(504);
        expect(JSON.parse(res.body)).toMatchObject({ code: "deadline-exceeded", status: 504 });
      }
    });
  });
}
