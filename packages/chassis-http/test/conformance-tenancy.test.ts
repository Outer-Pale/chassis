import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "@outer-pale/chassis-db";
import {
  CHASSIS_GLOBAL_TABLES,
  checkAnotherTenantRowIs404,
  checkAppRoleNotOwner,
  checkForgetfulQuery,
  checkIfMatch,
  checkReadSendsEtag,
  checkRouteIdempotency,
  checkTenantFirstAndRls,
  conformance,
  markedGlobalTables,
  mintInternalToken,
  seedTenantRows,
  startTestJwks,
  startTestPostgres,
  type ConformanceConnection,
  type RouteCheckContext,
  type SeededRows,
  type TestJwks,
  type TestPostgres,
} from "@outer-pale/chassis-testing";
import { buildExampleService, exampleRoutes, type AppVariant } from "./fixtures/tenancy/app.js";

const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/tenancy/${name}`, import.meta.url));
const chassisMigrationsDir = fileURLToPath(new URL("../../chassis-db/migrations", import.meta.url));
const settings = (pg: TestPostgres) => ({ host: pg.host, port: pg.port, poolMax: 2, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 });

/** One database per fixture, named `fx-<fixture>`, all in one container. */
const FIXTURES = ["good", "no-rls", "tenant-second", "unique-no-tenant", "int-tenant", "extra-global", "owner-view", "invoker-view", "extra-policy", "definer-fn", "or-policy", "partition"] as const;
const svc = (name: string): string => `fx-${name}`;

let pg: TestPostgres;
let jwks: TestJwks;
const conn = (name: string, role: "owner" | "app" | "postgres"): ConformanceConnection => {
  const entry = pg.services[svc(name)];
  if (entry === undefined) throw new Error(`no fixture ${name}`);
  return { host: pg.host, port: pg.port, database: entry.database, user: role === "postgres" ? "postgres" : entry[role], password: pg.password };
};
const tenancyOptions = (name: string, globalTables?: readonly string[]) => ({
  migrationsDir: `${fixture(name)}/migrations`,
  chassisMigrationsDir,
  ...(globalTables === undefined ? {} : { globalTables }),
});

beforeAll(async () => {
  jwks = await startTestJwks();
  pg = await startTestPostgres({ services: FIXTURES.map(svc) });
  for (const name of FIXTURES) {
    await migrate({ service: svc(name), settings: settings(pg), password: pg.password, serviceDir: fixture(name) });
  }
}, 180_000);
afterAll(async () => {
  await jwks?.close();
  await pg?.stop();
}, 60_000);

describe("tenancy: tenant first and RLS on (TN-1)", () => {
  it("passes on a table with the tenant first, RLS and the policy", async () => {
    expect(await checkTenantFirstAndRls(conn("good", "owner"), tenancyOptions("good"))).toEqual([]);
  });

  it("fails a table without RLS", async () => {
    const failures = await checkTenantFirstAndRls(conn("no-rls", "owner"), tenancyOptions("no-rls"));
    expect(failures.join("\n")).toContain("RLS");
    expect(failures.join("\n")).toContain("examples");
  });

  it("fails a global table that is not in the committed list, naming it", async () => {
    const failures = await checkTenantFirstAndRls(conn("extra-global", "owner"), tenancyOptions("extra-global"));
    expect(failures.join("\n")).toMatch(/country_codes.*not in the committed global list/);
    // Listing it makes the same fixture pass.
    expect(await checkTenantFirstAndRls(conn("extra-global", "owner"), tenancyOptions("extra-global", ["country_codes"]))).toEqual([]);
  });

  it("fails a listed global table that no migration marks", async () => {
    const failures = await checkTenantFirstAndRls(conn("good", "owner"), tenancyOptions("good", ["country_codes"]));
    expect(failures.join("\n")).toMatch(/country_codes.*no migration marks it/);
  });

  it("fails a primary key with the tenant second", async () => {
    const failures = await checkTenantFirstAndRls(conn("tenant-second", "owner"), tenancyOptions("tenant-second"));
    expect(failures.join("\n")).toContain("tenant_id must lead every primary key");
  });

  it("fails a unique key without the tenant", async () => {
    const failures = await checkTenantFirstAndRls(conn("unique-no-tenant", "owner"), tenancyOptions("unique-no-tenant"));
    expect(failures.join("\n")).toContain("tenant_id must lead every unique key");
  });

  it("fails a tenant_id that is not text", async () => {
    const failures = await checkTenantFirstAndRls(conn("int-tenant", "owner"), tenancyOptions("int-tenant"));
    expect(failures.join("\n")).toContain("tenant_id must be text not null");
  });

  it("M6: fails a view or materialized view that reads as its owner, naming it", async () => {
    const failures = (await checkTenantFirstAndRls(conn("owner-view", "owner"), tenancyOptions("owner-view"))).join("\n");
    expect(failures).toMatch(/view examples_report.*security_invoker/);
    expect(failures).toMatch(/materialized view examples_snapshot/);
  });

  it("M6: passes a view with security_invoker", async () => {
    expect(await checkTenantFirstAndRls(conn("invoker-view", "owner"), tenancyOptions("invoker-view"))).toEqual([]);
  });

  it("M6: fails a second permissive policy without the tenant comparison, and lets a restrictive one pass", async () => {
    const failures = await checkTenantFirstAndRls(conn("extra-policy", "owner"), tenancyOptions("extra-policy"));
    expect(failures).toEqual([expect.stringMatching(/table examples: permissive policy everyone_reads/)]);
  });

  it("M6: fails a policy that ORs more access onto the tenant comparison", async () => {
    const failures = await checkTenantFirstAndRls(conn("or-policy", "owner"), tenancyOptions("or-policy"));
    expect(failures).toEqual([expect.stringMatching(/table examples: permissive policy wide_reads/)]);
  });

  it("M6: fails a partition without RLS, though its parent has it", async () => {
    const failures = await checkTenantFirstAndRls(conn("partition", "owner"), tenancyOptions("partition"));
    expect(failures.join("\n")).toContain("table events_log_default: RLS is not enabled");
    expect(failures.join("\n")).not.toMatch(/table events_log:/);
  });

  it("M6: fails a security definer function, naming it", async () => {
    const failures = await checkTenantFirstAndRls(conn("definer-fn", "owner"), tenancyOptions("definer-fn"));
    expect(failures).toEqual([expect.stringMatching(/function count_examples.*security definer/)]);
  });

  it("reads the markers from the first line of the files: chassis-db's own table is the only chassis ones", () => {
    expect(markedGlobalTables(chassisMigrationsDir)).toEqual([
      "chassis_idempotency",
      "chassis_outbox",
      "chassis_heartbeat",
      "chassis_inbox",
      "chassis_parked",
      "chassis_delivery",
    ]);
    expect(markedGlobalTables(`${fixture("extra-global")}/migrations`)).toEqual(["country_codes"]);
    expect(markedGlobalTables(`${fixture("good")}/migrations`)).toEqual([]);
    expect([...CHASSIS_GLOBAL_TABLES]).toEqual([
      "chassis_idempotency",
      "chassis_outbox",
      "chassis_heartbeat",
      "chassis_inbox",
      "chassis_parked",
      "chassis_delivery",
      "chassis_migrations",
      "pgmigrations",
    ]);
  });
});

describe("tenancy: app role not owner (TN-2)", () => {
  it("passes for the app role", async () => {
    expect(await checkAppRoleNotOwner(conn("good", "owner"), conn("good", "app").user)).toEqual([]);
  });

  it("fails a service that connects as the owner", async () => {
    const failures = await checkAppRoleNotOwner(conn("good", "owner"), conn("good", "owner").user);
    expect(failures.join("\n")).toContain("is the owner of table examples");
  });

  it("fails a role with BYPASSRLS", async () => {
    const admin = conn("good", "postgres");
    await pg.admin("create role fx_bypass login bypassrls password 'x'");
    try {
      expect((await checkAppRoleNotOwner(admin, "fx_bypass")).join("\n")).toContain("BYPASSRLS");
    } finally {
      await pg.admin("drop role fx_bypass");
    }
  });
});

describe("tenancy: forgetful query and cross-tenant 404 (TN-3)", () => {
  const seed = async (name: string): Promise<SeededRows> => seedTenantRows(conn(name, "postgres"), "examples", { name: "seeded" });

  it("a query with no where clause sees one tenant under RLS, and both without it", async () => {
    expect(await checkForgetfulQuery(conn("good", "app"), "examples", await seed("good"))).toEqual([]);
    const failures = await checkForgetfulQuery(conn("no-rls", "app"), "examples", await seed("no-rls"));
    expect(failures.join("\n")).toContain("row(s) of another tenant");
  });

  // The fixture app's database is named for the service it is built as; `t` is `fx-<name>` here.
  const built = async (name: string, variant: AppVariant) => {
    const app = await buildExampleService(svc(name), jwks, conn(name, "app"), variant);
    return {
      ctx: {
        call: (method, url, headers, payload) => app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) }),
        tokenFor: (tenant) => mintInternalToken({ aud: svc(name), tenant }, { jwks }),
      } satisfies RouteCheckContext,
      close: () => app.close(),
    };
  };
  it("another tenant's row is 404 under RLS; a path without RLS answers 200 and fails", async () => {
    const good = await built("good", "good");
    try {
      expect(await checkAnotherTenantRowIs404(good.ctx, { method: "GET", url: "/v1/examples/{id}" }, await seed("good"))).toEqual([]);
    } finally {
      await good.close();
    }
    const broken = await built("no-rls", "good");
    try {
      const failures = await checkAnotherTenantRowIs404(broken.ctx, { method: "GET", url: "/v1/examples/{id}" }, await seed("no-rls"));
      expect(failures.join("\n")).toContain("answered 200, not 404");
    } finally {
      await broken.close();
    }
  });

  it("the read route sends a strong ETag; one that omits it fails", async () => {
    const good = await built("good", "good");
    const noEtag = await built("good", "no-etag");
    try {
      const rows = await seed("good");
      expect(await checkReadSendsEtag(good.ctx, { method: "GET", url: "/v1/examples/{id}" }, rows)).toEqual([]);
      expect((await checkReadSendsEtag(noEtag.ctx, { method: "GET", url: "/v1/examples/{id}" }, rows)).join("\n")).toContain("no strong ETag");
    } finally {
      await good.close();
      await noEtag.close();
    }
  });

  it("the change route answers 428 without If-Match and 412 with a stale one; one that ignores it fails", async () => {
    const good = await built("good", "good");
    const ignores = await built("good", "ignores-if-match");
    const change = { method: "PUT", url: "/v1/examples/{id}", payload: { name: "renamed" } };
    try {
      const rows = await seed("good");
      expect(await checkIfMatch(good.ctx, change, rows)).toEqual([]);
      const failures = await checkIfMatch(ignores.ctx, change, rows);
      expect(failures.join("\n")).toContain("without If-Match answered 200, not 428");
      expect(failures.join("\n")).toContain("stale If-Match answered 200, not 412");
    } finally {
      await good.close();
      await ignores.close();
    }
  });
});

describe("routes: create and change declare idempotency", () => {
  it("passes the routes of a service that declares it, and fails a POST with no idempotent", () => {
    const declared = exampleRoutes("good", undefined as never);
    expect(checkRouteIdempotency(declared)).toEqual([]);
    const failures = checkRouteIdempotency([...declared, { method: "POST", path: "/v1/examples" }]);
    expect(failures).toEqual(["POST /v1/examples: idempotent must be 'required', 'optional' or 'none'"]);
  });
});

// The registered checks, run for real against a service that passes them.
conformance(
  {
    name: "fx-suite",
    routes: exampleRoutes("good", undefined as never),
    build: (jwksForSuite, db) => {
      if (db === undefined) throw new Error("the suite gave no database");
      return buildExampleService("fx-suite", jwksForSuite, db);
    },
  },
  {
    routes: [{ method: "GET", url: "/v1/examples" }],
    database: {
      migrationsDir: `${fixture("good")}/migrations`,
      chassisMigrationsDir,
      migrate: (owner) => migrate({ service: "fx-suite", settings: { host: owner.host, port: owner.port, poolMax: 2, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 }, password: owner.password, serviceDir: fixture("good") }),
    },
    aggregate: {
      table: "examples",
      columns: { name: "seeded" },
      read: { method: "GET", url: "/v1/examples/{id}" },
      change: { method: "PUT", url: "/v1/examples/{id}", payload: { name: "renamed" } },
    },
  },
);
