import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Type from "typebox";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import type { Outbound, ServiceTokens } from "@outer-pale/chassis-core";
import { createDb, defineAggregate, migrate } from "@outer-pale/chassis-db";
import type { ChangeResult, Db } from "@outer-pale/chassis-db";
import { NotAResultOfThisTransactionError, defineEvent, events } from "@outer-pale/chassis-events";
import type { EventsTrx } from "@outer-pale/chassis-events";
import { http } from "@outer-pale/chassis-http";
import type { RouteDeclaration } from "@outer-pale/chassis-http";
import { TEST_ISSUER, mintInternalToken, startFakeOpenFga, startTestJwks, startTestPostgres } from "@outer-pale/chassis-testing";
import type { FakeOpenFga, TestJwks, TestPostgres } from "@outer-pale/chassis-testing";
import { GRANT_COMMAND, GRANT_DIRECT_FAILED, authz } from "../src/index.js";
import type { Authz, GrantTrxExtras } from "../src/index.js";
import { TOKEN, grantClients, memoryLogger, startGrantStubs } from "./grant-stubs.js";
import type { GrantStubs } from "./grant-stubs.js";
import { KEY, MODEL, STORE } from "./rig.js";

const AUDIENCE = "sample";
const SUB = "33333333-3333-4333-8333-333333333333";
const MODULE = `module sample
type sample_example
  relations
    define owner: [user]
    define can_read: [user]
`;
const RELATIONS = [
  { type: "sample_example", relation: "owner", sensitive: false },
  { type: "sample_example", relation: "can_read", sensitive: false },
];
const examples = defineAggregate({ type: "example", table: "examples" });
const payload = Type.Object({ name: Type.String() });
const defs = ["created", "changed"].map((verb) => defineEvent({ type: `sample.example.${verb}.v1`, aggregate: "example", kind: "state", major: 1, rev: 1, schema: payload }));

type GrantingTrx = EventsTrx & GrantTrxExtras;
const g = (trx: unknown): GrantingTrx => trx as GrantingTrx;

let pg: TestPostgres;
let jwks: TestJwks;
let fga: FakeOpenFga;
let stubs: GrantStubs;
let outbound: Outbound;
let tokens: ServiceTokens;
let emptyService: string;
let db: Db;
let az: Authz;
let tenant: string;
const logger = memoryLogger();

const q = (text: string): Promise<string> => pg.admin(text, "sample");
const outbox = async (where: string): Promise<Record<string, unknown>[]> =>
  JSON.parse((await q(`select coalesce(json_agg(t order by seq), '[]') from chassis_outbox t where ${where}`)) || "[]") as Record<string, unknown>[];
const commandsFor = (t: string): Promise<Record<string, unknown>[]> => outbox(`topic = 'cmd.permissions' and ce_tenantid = '${t}'`);
const request = (t: string) => ({ caller: { sub: SUB, client_id: "web", tenant: t }, id: randomUUID() });

function routes(): RouteDeclaration[] {
  return [
    {
      method: "POST",
      path: "/v1/examples",
      auth: "internal",
      callers: "person",
      idempotent: "optional",
      schema: { body: Type.Object({ name: Type.String() }), response: { 201: Type.Object({ id: Type.String() }) } },
      handler: async (req, reply) => {
        const { name } = req.body as { name: string };
        return db.tx(req, async (trx) => {
          const created = await g(trx).create(examples, { name });
          await g(trx).publish(created, "sample.example.created.v1", { name });
          await g(trx).grant(created, { relation: "owner" });
          reply.code(201);
          return { id: String(created.row["id"]) };
        });
      },
    },
  ];
}

async function build() {
  return http({ routes: routes(), logger: createChassisLogger({ service: "sample", write: () => undefined }), auth: { audience: AUDIENCE, issuer: TEST_ISSUER, jwksUrl: jwks.url }, lifecycle: createLifecycle() });
}

const headers = async (): Promise<Record<string, string>> => ({ "x-chassis-internal-token": await mintInternalToken({ aud: AUDIENCE, sub: SUB, tenant }, { jwks }) });

beforeAll(async () => {
  [pg, jwks, fga, stubs] = await Promise.all([
    startTestPostgres({ services: ["sample"] }),
    startTestJwks(),
    startFakeOpenFga({ storeId: STORE, modelId: MODEL, presharedKey: KEY }),
    startGrantStubs(),
  ]);
  emptyService = mkdtempSync(join(tmpdir(), "grant-"));
  mkdirSync(join(emptyService, "migrations"));
  const settings = { host: pg.host, port: pg.port, poolMax: 4, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir: emptyService });
  await q(
    `set role sample_owner;
     create table examples (tenant_id text not null, id uuid not null default uuidv7(), version bigint not null default 1, name text not null, primary key (tenant_id, id));
     alter table examples enable row level security; alter table examples force row level security;
     create policy t on examples using (tenant_id = current_setting('chassis.tenant_id')) with check (tenant_id = current_setting('chassis.tenant_id'))`,
  );
  ({ outbound, tokens } = grantClients(stubs, fga.url));
  az = authz({ service: "sample", outbound, settings: { url: fga.url, storeId: STORE, modelId: MODEL }, key: KEY, relations: RELATIONS, model: "src/authz/model.fga", modelSource: MODULE, tokens, logger });
  const ev = events({ service: "sample", schemaBase: "https://schemas.example.test", aggregates: ["example"], types: defs, ...az.eventsOptions });
  db = createDb({ service: "sample", settings, password: pg.password, extensions: [ev.extension, az.extension] });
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
  stubs.onGrant = undefined;
  logger.lines.length = 0;
});

describe("trx.grant", () => {
  it("grant: create writes the command and posts /v1/grants after commit", async () => {
    // When permissions receives the direct call, the command row is already committed (read from another connection).
    let seenAtGrant: Promise<Record<string, unknown>[]> | undefined;
    stubs.onGrant = () => {
      seenAtGrant = commandsFor(tenant);
    };
    const app = await build();
    const res = await app.inject({ method: "POST", url: "/v1/examples", headers: await headers(), payload: { name: "a" } });
    expect(res.statusCode).toBe(201);
    const id = (res.json() as { id: string }).id;
    const rows = await commandsFor(tenant);
    expect(rows).toHaveLength(1);
    const body = { object: `sample_example:${id}`, relation: "owner", user: `user:${SUB}`, version: 1, actor: { type: "app_user", id: SUB } };
    expect(rows[0]).toMatchObject({ kind: "command", topic: "cmd.permissions", type: GRANT_COMMAND, aggregateid: id, ce_subject: id, payload: body, ce_authtype: "app_user", ce_authid: SUB });
    expect(stubs.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /v1/service-tokens", "POST /v1/grants"]);
    expect(String(stubs.calls[0]?.headers.authorization)).toMatch(/^Basic /);
    expect(stubs.calls[1]?.headers["x-chassis-internal-token"]).toBe(TOKEN);
    expect(stubs.calls[1]?.headers.authorization).toBeUndefined();
    expect(stubs.calls[1]?.body).toEqual({ ...body, onBehalfOf: SUB });
    expect(await seenAtGrant).toHaveLength(1);
    expect(logger.lines).toHaveLength(0);
    await app.close();
  });

  it("grant-direct-failure-still-2xx: permissions answering 503 leaves 201, the command committed and one log line", async () => {
    stubs.mode = "503";
    const app = await build();
    const res = await app.inject({ method: "POST", url: "/v1/examples", headers: await headers(), payload: { name: "b" } });
    expect(res.statusCode).toBe(201);
    expect(await commandsFor(tenant)).toHaveLength(1);
    expect(logger.lines).toHaveLength(1);
    expect(logger.lines[0]?.fields).toMatchObject({ code: GRANT_DIRECT_FAILED, target: "permissions", reason: "status 503" });
    await app.close();
  });

  it("grant-foreign-result-refused: a result from another transaction throws and nothing commits", async () => {
    const earlier: ChangeResult = await db.tx(request(tenant), async (trx) => {
      const r = await g(trx).create(examples, { name: "first" });
      await g(trx).publish(r, "sample.example.created.v1", { name: "first" });
      return r;
    });
    const before = Number(await q(`select count(*) from chassis_outbox where ce_tenantid = '${tenant}'`));
    await expect(
      db.tx(request(tenant), async (trx) => {
        const r = await g(trx).create(examples, { name: "second" });
        await g(trx).publish(r, "sample.example.created.v1", { name: "second" });
        await g(trx).grant(earlier, { relation: "owner" });
      }),
    ).rejects.toBeInstanceOf(NotAResultOfThisTransactionError);
    expect(Number(await q(`select count(*) from chassis_outbox where ce_tenantid = '${tenant}'`))).toBe(before);
    expect(Number(await q(`select count(*) from examples where tenant_id = '${tenant}'`))).toBe(1);
    expect(stubs.calls).toHaveLength(0);
  });

  it("grant-version-at-call: on a change, the payload version is the row's version when grant runs", async () => {
    const created = await db.tx(request(tenant), async (trx) => {
      const r = await g(trx).create(examples, { name: "c" });
      await g(trx).publish(r, "sample.example.created.v1", { name: "c" });
      return r;
    });
    const id = String(created.row["id"]);
    const final = await db.tx(request(tenant), async (trx) => {
      const changed = await g(trx).change(examples, id, 1, async () => ({ name: "c2" }));
      await g(trx).publish(changed, "sample.example.changed.v1", { name: "c2" });
      // A second event moves the row on a version (Pitfall 4): the grant records the version it has now.
      await g(trx).publish(changed, "sample.example.changed.v1", { name: "c2" });
      await g(trx).grant(changed, { relation: "owner" });
      return changed;
    });
    expect(final.version).toBe(2);
    const rows = await commandsFor(tenant);
    expect(rows).toHaveLength(1);
    expect((rows[0]?.["payload"] as { version: number }).version).toBe(3);
    expect(await q(`select version from examples where tenant_id = '${tenant}' and id = '${id}'`)).toBe("3");
  });
});
