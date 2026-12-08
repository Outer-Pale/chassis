import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AUTHZ_CHECK_NAMES,
  authzChecks,
  checkCrossTenantNoCall,
  checkOwnCredentialCannotWrite,
  checkPersonRouteRefusesService,
  checkRefusalAuditOnce,
  checkRelationsDeclared,
  checkServiceRouteRefusesPerson,
  KNOWN_FAILING_R8,
  runKnownFailing,
  type AuthzCheckContext,
} from "../src/conformance-authz.js";
import { readOutboxAs } from "../src/conformance-events.js";
import { seedTenantRows, type ConformanceConnection, type SeededRows } from "../src/conformance-tenancy.js";
import type { InjectableService } from "../src/conformance.js";
import { startFakeOpenFga, type FakeOpenFga } from "../src/fake-openfga.js";
import { startTestJwks, type TestJwks } from "../src/jwks.js";
import { mintInternalToken } from "../src/minter.js";
import { startTestPostgres, type TestPostgres } from "../src/postgres.js";
import { ALL_FAULTS, brokenDeclaration, buildBrokenAuthzFixture } from "./fixtures/authz-broken.js";
import { FIXTURE_ROUTES, buildAuthzFixture, fixtureDeclaration } from "./fixtures/authz-pass.js";

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
const EVENTS_SQL = readFileSync(here("../../chassis-db/migrations/0002_events.sql"), "utf8");
const THINGS_SQL = "create table things (tenant_id uuid not null, id uuid not null default gen_random_uuid(), primary key (tenant_id, id))";
const OPENFGA = { storeId: "01JCONFORMANCESTORE00000000", modelId: "01JCONFORMANCEMODEL00000000", presharedKey: "conformance-key" };
const NO_ROWS: SeededRows = { a: "00000000-0000-4000-8000-00000000000a", b: "00000000-0000-4000-8000-00000000000b" };

let jwks: TestJwks;
let fake: FakeOpenFga;

const contextFor = (service: string, app: InjectableService, seeded: SeededRows, outbox?: ConformanceConnection): AuthzCheckContext => ({
  service,
  call: (method, url, headers, payload) => app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) }),
  token: (claims) => mintInternalToken({ aud: service, ...claims }, { jwks }),
  readOutbox: () => (outbox === undefined ? Promise.resolve([]) : readOutboxAs(outbox)),
  openFgaCalls: () => fake.requests().length,
  seeded,
});

beforeAll(async () => {
  jwks = await startTestJwks();
  fake = await startFakeOpenFga(OPENFGA);
});
afterAll(async () => {
  await fake?.stop();
  await jwks?.close();
});

describe("authz checks: names and wiring", () => {
  it("authzChecks lists the five checks, skipping a callers check with no route and saying why", () => {
    const options = { declaration: fixtureDeclaration(), fakeOpenFga: () => fake, refusedRoute: FIXTURE_ROUTES.read, crossTenantRoute: FIXTURE_ROUTES.read };
    expect(authzChecks(options).map((c) => c.name)).toEqual(Object.values(AUTHZ_CHECK_NAMES));
    expect(authzChecks(options).filter((c) => c.skip !== undefined).map((c) => c.name)).toEqual([AUTHZ_CHECK_NAMES.callersService, AUTHZ_CHECK_NAMES.callersPerson, AUTHZ_CHECK_NAMES.ownCredentialCannotWrite]);
    const full = authzChecks({ ...options, serviceRoute: FIXTURE_ROUTES.serviceOnly, personRoute: FIXTURE_ROUTES.personOnly, openFgaCredential: () => ({ url: fake.url, storeId: OPENFGA.storeId, presharedKey: OPENFGA.presharedKey }) });
    expect(full.filter((c) => c.skip !== undefined)).toEqual([]);
    expect(full.filter((c) => c.knownFailing !== undefined).map((c) => [c.name, c.knownFailing])).toEqual([[AUTHZ_CHECK_NAMES.ownCredentialCannotWrite, KNOWN_FAILING_R8]]);
  });

  it("chassis-testing does not import chassis-authz (D-08, no workspace cycle)", () => {
    for (const file of ["../package.json", "../src/conformance-authz.ts", "../src/conformance.ts", "../src/index.ts", "./fixtures/authz-pass.ts", "./fixtures/authz-broken.ts"]) {
      expect(readFileSync(here(file), "utf8"), file).not.toMatch(/@outer-pale\/chassis-(authz|http|db|events)["'/]/);
    }
  });
});

describe("conformance-relations-declared", () => {
  it("conformance-relations-declared: passes when every relation has sensitive set", () => {
    expect(checkRelationsDeclared(fixtureDeclaration())).toEqual([]);
  });

  it("conformance-relations-declared: fails on a fixture exporting one without, naming the check and the relation", () => {
    expect(checkRelationsDeclared(brokenDeclaration())).toEqual([`${AUTHZ_CHECK_NAMES.relationsDeclared}: thing#can_share has no sensitive flag`]);
    expect(checkRelationsDeclared(undefined)[0]).toContain(AUTHZ_CHECK_NAMES.relationsDeclared);
  });
});

describe("authz: own credential cannot write (known failing under R-8)", () => {
  const credential = (presharedKey: string) => ({ url: fake.url, storeId: OPENFGA.storeId, presharedKey });
  const check = (presharedKey: string) => {
    const found = authzChecks({ declaration: fixtureDeclaration(), fakeOpenFga: () => fake, refusedRoute: FIXTURE_ROUTES.read, crossTenantRoute: FIXTURE_ROUTES.read, openFgaCredential: () => credential(presharedKey) }).find(
      (c) => c.name === AUTHZ_CHECK_NAMES.ownCredentialCannotWrite,
    );
    if (found === undefined) throw new Error("no own-credential check");
    return found;
  };
  const noContext = {} as AuthzCheckContext;

  it("fails, naming the check, when the service's key can write, and deletes the tuple it wrote", async () => {
    const before = fake.requests().length;
    expect(await checkOwnCredentialCannotWrite(credential(OPENFGA.presharedKey), { type: "thing", relation: "viewer" })).toEqual([`${AUTHZ_CHECK_NAMES.ownCredentialCannotWrite}: a tuple write with the service's own credential answered 200, not 401 or 403`]);
    const writes = fake.requests().slice(before).map((r) => Object.keys(r.body as object));
    expect(writes).toEqual([["writes"], ["deletes"]]);
  });

  it("the run passes while the check fails: the failure is the expected result under R-8", async () => {
    await expect(runKnownFailing(check(OPENFGA.presharedKey), noContext)).resolves.toBeUndefined();
  });

  it("a write that is refused makes the run fail as unexpectedly passing, naming the marker to remove", async () => {
    expect(await checkOwnCredentialCannotWrite(credential("not-the-key"), { type: "thing", relation: "viewer" })).toEqual([]);
    await expect(runKnownFailing(check("not-the-key"), noContext)).rejects.toThrow(`${AUTHZ_CHECK_NAMES.ownCredentialCannotWrite}: unexpectedly passing; remove the known-failing marker (${KNOWN_FAILING_R8})`);
  });
});

describe("caller kinds both ways", () => {
  const build = (broken: boolean) => (broken ? buildBrokenAuthzFixture : buildAuthzFixture)({ service: "authzcallers", jwks, openfga: { ...OPENFGA, url: fake.url } });

  it("conformance-callers-service: passes when a callers 'service' route refuses a person token; fails on a fixture that serves it", async () => {
    const pass = build(false);
    const broken = build(true);
    expect(await checkServiceRouteRefusesPerson(contextFor("authzcallers", pass, NO_ROWS), FIXTURE_ROUTES.serviceOnly)).toEqual([]);
    const failures = await checkServiceRouteRefusesPerson(contextFor("authzcallers", broken, NO_ROWS), FIXTURE_ROUTES.serviceOnly);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(AUTHZ_CHECK_NAMES.callersService);
    expect(failures[0]).toContain("200");
    await pass.close();
    await broken.close();
  });

  it("conformance-callers-person: passes when a callers 'person' route refuses a service token; fails on a fixture that serves it", async () => {
    const pass = build(false);
    const broken = build(true);
    expect(await checkPersonRouteRefusesService(contextFor("authzcallers", pass, NO_ROWS), FIXTURE_ROUTES.personOnly)).toEqual([]);
    const failures = await checkPersonRouteRefusesService(contextFor("authzcallers", broken, NO_ROWS), FIXTURE_ROUTES.personOnly);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(AUTHZ_CHECK_NAMES.callersPerson);
    await pass.close();
    await broken.close();
  });
});

describe("with a database", () => {
  const SERVICES = ["authzpass", "authzbroken"] as const;
  let postgres: TestPostgres;
  const apps: Record<string, InjectableService> = {};
  const seeded: Record<string, SeededRows> = {};
  const superuser = (service: string): ConformanceConnection => {
    const s = postgres.services[service];
    if (s === undefined) throw new Error(`no test database ${service}`);
    return { host: postgres.host, port: postgres.port, database: s.database, user: "postgres", password: postgres.password };
  };
  const ctx = (service: string): AuthzCheckContext => contextFor(service, apps[service] as InjectableService, seeded[service] as SeededRows, superuser(service));

  beforeAll(async () => {
    postgres = await startTestPostgres({ services: [...SERVICES] });
    for (const service of SERVICES) {
      const client = new pg.Client(superuser(service));
      await client.connect();
      try {
        await client.query(`begin; ${EVENTS_SQL}; ${THINGS_SQL}; commit`);
      } finally {
        await client.end();
      }
      seeded[service] = await seedTenantRows(superuser(service), "things");
      const options = { service, jwks, db: superuser(service), openfga: { ...OPENFGA, url: fake.url } };
      apps[service] = service === "authzpass" ? buildAuthzFixture(options) : buildBrokenAuthzFixture(options);
    }
  }, 240_000);
  afterAll(async () => {
    for (const app of Object.values(apps)) await app.close();
    await postgres?.stop();
  }, 60_000);

  it("conformance-refusal-audit: two refusals answer 403 and write one refusal row on the passing fixture", async () => {
    expect(await checkRefusalAuditOnce(ctx("authzpass"), FIXTURE_ROUTES.read)).toEqual([]);
    const rows = (await ctx("authzpass").readOutbox()).filter((r) => r.type === "authzpass.audit.refusal.v1");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe("audit");
  });

  it("conformance-refusal-audit: fails on the fixture that writes a row per refusal, naming the check", async () => {
    expect(ALL_FAULTS.auditEveryRefusal).toBe(true);
    expect(await checkRefusalAuditOnce(ctx("authzbroken"), FIXTURE_ROUTES.read)).toEqual([
      `${AUTHZ_CHECK_NAMES.refusalAuditOnce}: two refusals in a minute wrote 2 authzbroken.audit.refusal.v1 row(s), not one`,
    ]);
  });

  it("conformance-cross-tenant-no-call: passes when a cross-tenant read answers 404 and the fake recorded no call; fails on a fixture that asks OpenFGA", async () => {
    expect(await checkCrossTenantNoCall(ctx("authzpass"), FIXTURE_ROUTES.read)).toEqual([]);
    const failures = await checkCrossTenantNoCall(ctx("authzbroken"), FIXTURE_ROUTES.read);
    expect(failures).toEqual([`${AUTHZ_CHECK_NAMES.crossTenantNoCall}: 1 OpenFGA call(s) made for another tenant's object`]);
  });

  it("every check passes on the passing fixture and every check fails, by name, on the broken one", async () => {
    const options = (service: string) => ({
      declaration: service === "authzpass" ? fixtureDeclaration() : brokenDeclaration(),
      fakeOpenFga: () => fake,
      refusedRoute: FIXTURE_ROUTES.read,
      crossTenantRoute: FIXTURE_ROUTES.read,
      serviceRoute: FIXTURE_ROUTES.serviceOnly,
      personRoute: FIXTURE_ROUTES.personOnly,
      openFgaCredential: () => ({ url: fake.url, storeId: OPENFGA.storeId, presharedKey: OPENFGA.presharedKey }),
    });
    for (const check of authzChecks(options("authzpass"))) if (check.knownFailing === undefined) expect(await check.run(ctx("authzpass")), check.name).toEqual([]);
    for (const check of authzChecks(options("authzbroken"))) {
      const failures = await check.run(ctx("authzbroken"));
      expect(failures.length, `${check.name} passed on the broken fixture`).toBeGreaterThan(0);
      for (const f of failures) expect(f.startsWith(`${check.name}: `), f).toBe(true);
    }
  });
});
