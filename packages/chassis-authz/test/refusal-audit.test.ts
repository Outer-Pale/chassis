import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Type from "typebox";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle, createOutbound } from "@outer-pale/chassis-core";
import type { Outbound, OutboundSettingsType } from "@outer-pale/chassis-core";
import { createDb, createIdempotencyStore, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import { events } from "@outer-pale/chassis-events";
import { http } from "@outer-pale/chassis-http";
import type { RouteDeclaration } from "@outer-pale/chassis-http";
import { TEST_ISSUER, mintInternalToken, startFakeOpenFga, startTestJwks, startTestPostgres } from "@outer-pale/chassis-testing";
import type { FakeOpenFga, TestJwks, TestPostgres } from "@outer-pale/chassis-testing";
import { authz } from "../src/index.js";
import type { Authz } from "../src/index.js";
import { KEY, MODEL, MODULE, RELATIONS, STORE } from "./rig.js";

const AUDIENCE = "sample";
const SUB = "33333333-3333-4333-8333-333333333333";
const target = { breaker: { threshold: 0.5, windowMs: 10_000, minimumRps: 2, halfOpenAfterMs: 5_000 }, bulkhead: 32, retries: 0 };
const outboundSettings: OutboundSettingsType = { default: target, openfga: target, permissions: target, edgeAuth: target };

let pg: TestPostgres;
let jwks: TestJwks;
let fake: FakeOpenFga;
let outbound: Outbound;
let emptyService: string;
let db: Db;
let az: Authz;
let tenant: string;

const q = (text: string): Promise<string> => pg.admin(text, "sample");
const audits = async (): Promise<Record<string, unknown>[]> =>
  JSON.parse((await q("select coalesce(json_agg(t order by seq), '[]') from chassis_outbox t where type = 'sample.audit.refusal.v1'")) || "[]") as Record<string, unknown>[];

const Ok = Type.Object({ ok: Type.Boolean() });
const Id = Type.Object({ id: Type.String() });

function routes(): RouteDeclaration[] {
  return [
    {
      method: "POST",
      path: "/v1/things",
      auth: "internal",
      callers: "person",
      idempotent: "required",
      schema: { body: Type.Object({ id: Type.String() }), response: { 201: Ok } },
      handler: async (request, reply) => {
        const { id } = request.body as { id: string };
        return db.tx(request, async () => {
          await az.require(request, "can_read", { type: "sample_example", id, tenant: request.caller.tenant });
          reply.code(201);
          return { ok: true };
        });
      },
    },
    {
      method: "GET",
      path: "/v1/things/{id}",
      auth: "internal",
      callers: "person",
      schema: { params: Id, response: { 200: Ok } },
      handler: async (request) => {
        const { id } = request.params as { id: string };
        await az.require(request, "can_read", { type: "sample_example", id, tenant: request.caller.tenant });
        return { ok: true };
      },
    },
  ];
}

async function build() {
  const logger = createChassisLogger({ service: "sample", write: () => undefined });
  return http({ routes: routes(), logger, auth: { audience: AUDIENCE, issuer: TEST_ISSUER, jwksUrl: jwks.url }, lifecycle: createLifecycle(), db: createIdempotencyStore(db) });
}

const headers = async (extra: Record<string, string> = {}): Promise<Record<string, string>> => ({
  "x-chassis-internal-token": await mintInternalToken({ aud: AUDIENCE, sub: SUB, tenant }, { jwks }),
  ...extra,
});

beforeAll(async () => {
  [pg, jwks, fake] = await Promise.all([
    startTestPostgres({ services: ["sample"] }),
    startTestJwks(),
    startFakeOpenFga({ storeId: STORE, modelId: MODEL, presharedKey: KEY }),
  ]);
  emptyService = mkdtempSync(join(tmpdir(), "refusal-audit-"));
  mkdirSync(join(emptyService, "migrations"));
  const settings = { host: pg.host, port: pg.port, poolMax: 4, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir: emptyService });
  outbound = createOutbound({ targets: { openfga: { url: fake.url } }, settings: outboundSettings, report: () => {} });
  az = authz({ service: "sample", outbound, settings: { url: fake.url, storeId: STORE, modelId: MODEL }, key: KEY, relations: RELATIONS, model: "src/authz/model.fga", modelSource: MODULE });
  const ev = events({ service: "sample", schemaBase: "https://schemas.example.test", aggregates: ["example"], types: [], ...az.eventsOptions });
  db = createDb({ service: "sample", settings, password: pg.password, extensions: [ev.extension] });
  az.useDb(db);
}, 240_000);

afterAll(async () => {
  await outbound?.close();
  await db?.destroy();
  await Promise.all([pg?.stop(), fake?.stop()]);
  if (emptyService) rmSync(emptyService, { recursive: true, force: true });
}, 60_000);

beforeEach(() => {
  // A new tenant per test keeps each test's refusal window and rows apart.
  tenant = randomUUID();
});

describe("refusal audit", () => {
  it("refusal-audit: refused POST with Idempotency-Key writes one record and answers 403", async () => {
    const app = await build();
    const res = await app.inject({ method: "POST", url: "/v1/things", headers: await headers({ "idempotency-key": "key-0123456789abcdef" }), payload: { id: "1" } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "forbidden", status: 403 });
    const rows = (await audits()).filter((r) => r["ce_tenantid"] === tenant);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "audit",
      topic: "audit.sample",
      type: "sample.audit.refusal.v1",
      payload: { action: "can_read", object: "sample_example:1", reason: "denied" },
      ce_authtype: "app_user",
      ce_authid: SUB,
    });
    // The handler's transaction rolled back, so nothing was stored for the key, and no second transaction was refused.
    expect(Number(await q(`select count(*) from chassis_idempotency`))).toBe(0);
    await app.close();
  });

  it("refusal-audit: a refused GET writes one record and answers 403", async () => {
    const app = await build();
    const res = await app.inject({ method: "GET", url: "/v1/things/2", headers: await headers() });
    expect(res.statusCode).toBe(403);
    const rows = (await audits()).filter((r) => r["ce_tenantid"] === tenant);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ payload: { action: "can_read", object: "sample_example:2", reason: "denied" }, ce_authid: SUB });
    await app.close();
  });

  it("refusal-audit: a second refusal of the same triple in the window answers 403 and writes nothing", async () => {
    const app = await build();
    for (let i = 0; i < 3; i += 1) {
      const res = await app.inject({ method: "GET", url: "/v1/things/3", headers: await headers() });
      expect(res.statusCode).toBe(403);
    }
    expect((await audits()).filter((r) => r["ce_tenantid"] === tenant)).toHaveLength(1);
    await app.close();
  });

  it("refusal-audit: an allowed check writes nothing and answers 200", async () => {
    fake.allow(`user:${SUB}`, "can_read", "sample_example:4");
    const app = await build();
    const res = await app.inject({ method: "GET", url: "/v1/things/4", headers: await headers() });
    expect(res.statusCode).toBe(200);
    expect((await audits()).filter((r) => r["ce_tenantid"] === tenant)).toHaveLength(0);
    await app.close();
  });
});
