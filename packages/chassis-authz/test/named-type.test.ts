import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Type from "typebox";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Outbound } from "@outer-pale/chassis-core";
import { createDb, defineAggregate, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import { defineEvent, events } from "@outer-pale/chassis-events";
import type { EventsTrx } from "@outer-pale/chassis-events";
import { startFakeOpenFga, startTestPostgres } from "@outer-pale/chassis-testing";
import type { FakeOpenFga, TestPostgres } from "@outer-pale/chassis-testing";
import { authz } from "../src/index.js";
import type { Authz, GrantTrxExtras } from "../src/index.js";
import { grantClients, startGrantStubs } from "./grant-stubs.js";
import type { GrantStubs } from "./grant-stubs.js";
import { KEY, MODEL, STORE, problemOf } from "./rig.js";

// The `people` service of Setpiece's docs/designs/org-admin.md: its organisation aggregate is the base module's `tenant`.
const SUB = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";
const BASE = `module base
type user
type tenant
  relations
    define member: [user]
    define admin: [user]
`;
const MODULE = `module people
extend type tenant
  relations
    define can_manage_people: admin
type people_team
  relations
    define lead: [user]
`;
const RELATIONS = [
  { type: "tenant", relation: "admin", sensitive: true },
  { type: "tenant", relation: "can_manage_people", sensitive: true },
  { type: "people_team", relation: "lead", sensitive: false },
];
const organisations = defineAggregate({ type: "organisation", table: "organisations" });
const teams = defineAggregate({ type: "team", table: "teams" });
const payload = Type.Object({});
const defs = ["organisation", "team"].map((aggregate) => defineEvent({ type: `people.${aggregate}.changed.v1`, aggregate, kind: "state", major: 1, rev: 1, schema: payload }));

const g = (trx: unknown): EventsTrx & GrantTrxExtras => trx as EventsTrx & GrantTrxExtras;

let pg: TestPostgres;
let fga: FakeOpenFga;
let stubs: GrantStubs;
let outbound: Outbound;
let emptyService: string;
let db: Db;
let az: Authz;
let tenant: string;

const request = (extra: object = {}) => ({ caller: { sub: SUB, client_id: "web", tenant }, id: randomUUID(), ...extra });
const sent = (path: string) => stubs.calls.filter((c) => c.path === path).map((c) => c.body);
const commands = async (): Promise<{ object: string }[]> =>
  JSON.parse(await pg.admin(`select coalesce(json_agg(payload order by seq), '[]') from chassis_outbox where topic = 'cmd.permissions' and ce_tenantid = '${tenant}'`, "people")) as { object: string }[];

/** The caller's organisation row, whose id is the tenant id, with SUB as its admin. */
const createOrganisation = () =>
  db.tx(request(), async (trx) => {
    const created = await g(trx).create(organisations, { id: tenant });
    await g(trx).publish(created, "people.organisation.changed.v1", {});
    await g(trx).grant(created, { relation: "admin" });
  });

beforeAll(async () => {
  [pg, fga, stubs] = await Promise.all([startTestPostgres({ services: ["people"] }), startFakeOpenFga({ storeId: STORE, modelId: MODEL, presharedKey: KEY }), startGrantStubs()]);
  emptyService = mkdtempSync(join(tmpdir(), "named-type-"));
  mkdirSync(join(emptyService, "migrations"));
  const settings = { host: pg.host, port: pg.port, poolMax: 4, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "people", settings, password: pg.password, serviceDir: emptyService });
  for (const table of ["organisations", "teams"]) {
    await pg.admin(
      `set role people_owner;
       create table ${table} (tenant_id text not null, id uuid not null default uuidv7(), version bigint not null default 1, primary key (tenant_id, id));
       alter table ${table} enable row level security; alter table ${table} force row level security;
       create policy t on ${table} using (tenant_id = current_setting('chassis.tenant_id')) with check (tenant_id = current_setting('chassis.tenant_id'))`,
      "people",
    );
  }
  const clients = grantClients(stubs, fga.url);
  outbound = clients.outbound;
  az = authz({
    service: "people",
    outbound,
    settings: { url: fga.url, storeId: STORE, modelId: MODEL },
    key: KEY,
    relations: RELATIONS,
    model: "src/authz/model.fga",
    modelSource: MODULE,
    baseSource: BASE,
    types: { organisation: "tenant" },
    tokens: clients.tokens,
  });
  const ev = events({ service: "people", schemaBase: "https://schemas.example.test", aggregates: ["organisation", "team"], types: defs, ...az.eventsOptions });
  db = createDb({ service: "people", settings, password: pg.password, extensions: [ev.extension, az.extension] });
  az.useDb(db);
}, 240_000);

afterAll(async () => {
  await outbound?.close();
  await db?.destroy();
  await Promise.all([pg?.stop(), fga?.stop(), stubs?.stop()]);
  if (emptyService) rmSync(emptyService, { recursive: true, force: true });
}, 60_000);

beforeEach(() => {
  tenant = randomUUID();
  stubs.calls.length = 0;
  stubs.mode = "ok";
  stubs.revokeMode = "ok";
});

describe("an aggregate whose OpenFGA type is named in authz({ types })", () => {
  it("named-type-grant: the command and the direct call both name the given type", async () => {
    await createOrganisation();
    const body = { object: `tenant:${tenant}`, relation: "admin", user: `user:${SUB}`, version: 1 };
    expect(await commands()).toEqual([expect.objectContaining(body)]);
    expect(sent("/v1/grants")).toEqual([expect.objectContaining(body)]);
  });

  it("named-type-revoke: the revoke names the given type, and the change it is about still has to happen", async () => {
    await createOrganisation();
    const req = request({ headers: { "idempotency-key": `demote-${randomUUID()}`, "if-match": '"1"' } });
    await az.revoke(req, { aggregate: organisations, id: tenant }, { relation: "admin", user: `user:${OTHER}` });
    expect(sent("/v1/revokes")).toEqual([expect.objectContaining({ object: `tenant:${tenant}`, relation: "admin", user: `user:${OTHER}`, version: 2 })]);
    await expect(db.tx(req, async () => undefined)).rejects.toThrow(/was revoked on but not changed/);
    await db.tx(req, async (trx) => {
      const changed = await g(trx).change(organisations, tenant, 1, async () => ({}));
      await g(trx).publish(changed, "people.organisation.changed.v1", {});
    });
  });

  it("named-type-require-stored: the check asks OpenFGA about the given type", async () => {
    await createOrganisation();
    expect(await problemOf(az.requireStored(request(), "can_manage_people", { aggregate: organisations, id: tenant }))).toMatchObject({ status: 403 });
    fga.allow(`user:${SUB}`, "can_manage_people", `tenant:${tenant}`);
    await az.requireStored(request(), "can_manage_people", { aggregate: organisations, id: tenant });
  });

  it("named-type-others-unchanged: an aggregate not named keeps <service>_<aggregate>", async () => {
    await db.tx(request(), async (trx) => {
      const created = await g(trx).create(teams, {});
      await g(trx).publish(created, "people.team.changed.v1", {});
      await g(trx).grant(created, { relation: "lead" });
      await expect(g(trx).grant(created, { relation: "admin" })).rejects.toThrow(/"admin" on type "people_team" is not declared/);
    });
    expect((await commands()).map((c) => c.object.split(":")[0])).toEqual(["people_team"]);
  });
});
