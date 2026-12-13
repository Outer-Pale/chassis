import { afterAll, beforeAll, describe, expect, it as vitestIt } from "vitest";
import { startTestJwks, type TestJwks } from "./jwks.js";
import { mintInternalToken, type MintClaims } from "./minter.js";
import { startTestPostgres, type TestPostgres } from "./postgres.js";
import {
  checkAnotherTenantRowIs404,
  checkAppRoleNotOwner,
  checkForgetfulQuery,
  checkIfMatch,
  checkReadSendsEtag,
  checkRouteIdempotency,
  checkTenantFirstAndRls,
  seedTenantRows,
  type ConformanceConnection,
  type DeclaredRoute,
  type RouteCheckContext,
  type SeededRows,
} from "./conformance-tenancy.js";
import {
  EVENT_CALLER,
  checkChangeWithoutEventFails,
  checkEnvelopeFromCaller,
  checkEventTables,
  checkOutboxPrivileges,
  checkUndeclaredTypeRefused,
  readOutboxAs,
  type ConformanceEvents,
  type EventCheckContext,
} from "./conformance-events.js";
import { authzChecks, runKnownFailing, type AuthzCheckContext, type ConformanceAuthz } from "./conformance-authz.js";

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
   * When `options.database` is set, `db` holds the `<db>_app` connection of a fresh, migrated Postgres 18 database.
   */
  build(jwks: TestJwks, db?: ConformanceConnection): Promise<InjectableService>;
  /**
   * The routes the service declares (the array it passes to `http()`). When set, the check
   * `routes: create and change declare idempotency` runs over them.
   */
  routes?: readonly DeclaredRoute[];
}

/** A route that exists in the service and answers a valid token with a non-error status. */
export interface ConformanceRoute {
  method: string;
  /** A concrete URL, with path parameters filled in. */
  url: string;
  payload?: unknown;
  /** `none-internal` marks a route of edge-auth that takes no token; its token checks are skipped with a stated reason. */
  auth?: "internal" | "none-internal";
  /**
   * Claims every token the checks send to this route carries, over the test defaults: for a `callers: "service"` route,
   * a service caller's `sub` and `client_id` (`svc:<name>`), so its valid token is not refused as a person's.
   */
  claims?: Partial<MintClaims>;
}

/**
 * The database the tenancy checks run against. The caller passes chassis-db's `migrate` and its shipped migrations
 * directory, so chassis-testing depends on no other chassis package.
 */
export interface ConformanceDatabase {
  /** The service's `migrations` directory (the one holding its `.sql` files). */
  migrationsDir: string;
  /** chassis-db's own shipped `migrations` directory. */
  chassisMigrationsDir: string;
  /** Applies both tracks to the test database as `<db>_owner`; the suite names the database and calls this once. */
  migrate(owner: ConformanceConnection): Promise<unknown>;
  /** The service's global tables beyond `chassis_idempotency`, `chassis_migrations` and `pgmigrations`: the committed list. */
  globalTables?: readonly string[];
}

/** The aggregate the ETag and cross-tenant checks run against. Needs `database`. */
export interface ConformanceAggregate {
  /** The table of the aggregate. The suite seeds one row each for two tenants, as the superuser. */
  table: string;
  /** Other not-null columns the seeded rows need, by column name. */
  columns?: Record<string, unknown>;
  /** The read route; `{id}` in `url` stands for a row id. It answers 200 with an `ETag` for the tenant's own row. */
  read: ConformanceRoute;
  /** The change route; `{id}` in `url` stands for a row id, `payload` is a valid body. */
  change: ConformanceRoute;
  /** The create route, named for the service's own tests; the suite does not call it. */
  create?: ConformanceRoute;
}

export interface ConformanceOptions {
  routes: readonly ConformanceRoute[];
  /** Adds the checks `tenancy: tenant first and RLS on` and `tenancy: app role not owner`. */
  database?: ConformanceDatabase;
  /** With `database`, adds `tenancy: forgetful query sees one tenant`, `tenancy: another tenant's row is 404`, `etag: read sends ETag` and `etag: If-Match 428 and 412`. */
  aggregate?: ConformanceAggregate;
  /**
   * With `database`, adds `events: chassis tables match the design`, `events: app role cannot rewrite the outbox`,
   * `events: undeclared type refused at write`, `events: envelope from the caller` and `events: change without event fails commit`.
   * Omitted, none of them run, so a service without events is unaffected.
   */
  events?: ConformanceEvents;
  /**
   * With `database` and `aggregate`, adds `authz: relations declare sensitivity`, `authz: one refusal audit per minute`,
   * `authz: cross-tenant check makes no OpenFGA call`, `authz: service route refuses a person` and
   * `authz: person route refuses a service` (CONTEXT D-32), and `authz: own credential cannot write`, which is
   * known failing under R-8: it passes the run while it fails, and fails the run once it passes. Omitted, none of them run.
   */
  authz?: ConformanceAuthz;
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
  let postgres: TestPostgres | undefined;
  let conns: { app: ConformanceConnection; owner: ConformanceConnection; superuser: ConformanceConnection } | undefined;
  let seeded: SeededRows | undefined;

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
  const valid = (route: ConformanceRoute) => mintInternalToken({ aud: audience, ...route.claims }, { jwks: theJwks() });

  describe(`conformance: ${service.name}`, () => {
    beforeAll(async () => {
      expect(options.routes.length, "conformance needs at least one route").toBeGreaterThan(0);
      if (routes.length === 0) return;
      jwks = await startTestJwks();
      if (options.database !== undefined) {
        postgres = await startTestPostgres({ services: [service.name] });
        const entry = postgres.services[service.name];
        if (entry === undefined) throw new Error("conformance: no test database for the service");
        const conn = (database: string, user: string): ConformanceConnection => ({ host: postgres?.host ?? "", port: postgres?.port ?? 0, database, user, password: postgres?.password ?? "" });
        conns = { app: conn(entry.database, entry.app), owner: conn(entry.database, entry.owner), superuser: conn(entry.database, "postgres") };
        await options.database.migrate(conns.owner);
        if (options.aggregate !== undefined) seeded = await seedTenantRows(conns.superuser, options.aggregate.table, options.aggregate.columns);
      }
      app = await service.build(jwks, conns?.app);
    }, 180_000);
    afterAll(async () => {
      await app?.close();
      await jwks?.close();
      await postgres?.stop();
    }, 60_000);

    if (skipped.length > 0 && routes.length > 0) {
      vitestIt.skip(`identity: ${skipped.length} none-internal route(s) not checked (skipped: ${NONE_INTERNAL_SKIP_REASON})`, () => undefined);
    }

    it("identity: forged header ignored", async () => {
      const forged = { "x-user-id": "forged-user", "x-tenant-id": "forged-tenant", "x-forwarded-user": "forged-user" };
      for (const route of routes) {
        const token = await valid(route);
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
      for (const route of routes) {
        const token = await mintInternalToken({ aud: audience, ...route.claims }, { jwks: theJwks(), typ: "JWT" });
        expect((await call(route, { [TOKEN_HEADER]: token })).statusCode).toBe(401);
      }
    });

    it("identity: wrong aud refused", async () => {
      for (const route of routes) {
        const token = await mintInternalToken({ ...route.claims }, { jwks: theJwks(), aud: `not-${audience}` });
        expect((await call(route, { [TOKEN_HEADER]: token })).statusCode).toBe(401);
      }
    });

    it("identity: HS256 refused", async () => {
      for (const route of routes) {
        const token = await mintInternalToken({ aud: audience, ...route.claims }, { jwks: theJwks(), alg: "HS256" });
        expect((await call(route, { [TOKEN_HEADER]: token })).statusCode).toBe(401);
      }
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
      for (const route of routes) {
        const res = await call(route, { [TOKEN_HEADER]: await valid(route), "x-chassis-budget-ms": "0" });
        expect(res.statusCode, `${route.method} ${route.url}`).toBe(504);
        expect(JSON.parse(res.body)).toMatchObject({ code: "deadline-exceeded", status: 504 });
      }
    });

    const database = options.database;
    const aggregate = options.aggregate;
    const theConns = () => {
      if (conns === undefined) throw new Error("conformance: the database was not built");
      return conns;
    };
    const theSeeded = (): SeededRows => {
      if (seeded === undefined) throw new Error("conformance: no rows were seeded");
      return seeded;
    };
    const routeContext = (): RouteCheckContext => ({
      call: (method, url, headers, payload) => theApp().inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) }),
      tokenFor: (tenant) => mintInternalToken({ aud: audience, tenant }, { jwks: theJwks() }),
    });

    if (database !== undefined) {
      vitestIt("tenancy: tenant first and RLS on", async () => {
        const failures = await checkTenantFirstAndRls(theConns().owner, {
          migrationsDir: database.migrationsDir,
          chassisMigrationsDir: database.chassisMigrationsDir,
          ...(database.globalTables === undefined ? {} : { globalTables: database.globalTables }),
        });
        expect(failures).toEqual([]);
      });

      vitestIt("tenancy: app role not owner", async () => {
        expect(await checkAppRoleNotOwner(theConns().owner, theConns().app.user)).toEqual([]);
      });
    }

    if (database !== undefined && aggregate !== undefined) {
      vitestIt("tenancy: forgetful query sees one tenant", async () => {
        expect(await checkForgetfulQuery(theConns().app, aggregate.table, theSeeded())).toEqual([]);
      });

      vitestIt("tenancy: another tenant's row is 404", async () => {
        expect(await checkAnotherTenantRowIs404(routeContext(), aggregate.read, theSeeded())).toEqual([]);
      });

      vitestIt("etag: read sends ETag", async () => {
        expect(await checkReadSendsEtag(routeContext(), aggregate.read, theSeeded())).toEqual([]);
      });

      vitestIt("etag: If-Match 428 and 412", async () => {
        expect(await checkIfMatch(routeContext(), aggregate.change, theSeeded())).toEqual([]);
      });
    }

    const events = options.events;
    if (events !== undefined) {
      const eventContext = (): EventCheckContext => ({ caller: EVENT_CALLER, readOutbox: () => readOutboxAs(theConns().superuser) });
      vitestIt("events: chassis tables match the design", async () => {
        expect(await checkEventTables(theConns().superuser)).toEqual([]);
      });

      vitestIt("events: app role cannot rewrite the outbox", async () => {
        expect(await checkOutboxPrivileges(theConns().superuser, theConns().app.user)).toEqual([]);
      });

      vitestIt("events: undeclared type refused at write", async () => {
        expect(await checkUndeclaredTypeRefused(eventContext(), (ctx) => events.probes.writeUndeclared(ctx))).toEqual([]);
      });

      vitestIt("events: envelope from the caller", async () => {
        expect(await checkEnvelopeFromCaller(eventContext(), (ctx) => events.probes.create(ctx))).toEqual([]);
      });

      vitestIt("events: change without event fails commit", async () => {
        expect(await checkChangeWithoutEventFails(eventContext(), (ctx) => events.probes.changeWithoutEvent(ctx))).toEqual([]);
      });
    }

    const authz = options.authz;
    if (authz !== undefined) {
      if (database === undefined || aggregate === undefined) throw new Error("conformance: the authz checks need the database and aggregate options");
      const authzContext = (): AuthzCheckContext => ({
        service: service.name,
        call: (method, url, headers, payload) => theApp().inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) }),
        token: (claims) => mintInternalToken({ aud: audience, ...claims }, { jwks: theJwks() }),
        readOutbox: () => readOutboxAs(theConns().superuser),
        openFgaCalls: () => authz.fakeOpenFga().requests().length,
        seeded: theSeeded(),
      });
      for (const check of authzChecks(authz)) {
        const known = check.knownFailing;
        if (check.skip !== undefined) vitestIt.skip(`${check.name} (skipped: ${check.skip})`, () => undefined);
        else if (known !== undefined) {
          // A known failure passes the run and is listed by name; a check that starts passing fails it, so the marker goes.
          vitestIt(`${check.name} (${known})`, () => runKnownFailing(check, authzContext()));
        } else vitestIt(check.name, async () => expect(await check.run(authzContext())).toEqual([]));
      }
    }

    if (service.routes !== undefined) {
      const declared = service.routes;
      vitestIt("routes: create and change declare idempotency", () => {
        expect(checkRouteIdempotency(declared)).toEqual([]);
      });
    }
  });
}
