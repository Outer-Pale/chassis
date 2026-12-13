import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Type from "typebox";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import type { Outbound, ServiceTokens } from "@outer-pale/chassis-core";
import { createDb, createIdempotencyStore, defineAggregate, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import { defineEvent, events } from "@outer-pale/chassis-events";
import type { EventsTrx } from "@outer-pale/chassis-events";
import { http, ifMatch } from "@outer-pale/chassis-http";
import type { RouteDeclaration } from "@outer-pale/chassis-http";
import { TEST_ISSUER, mintInternalToken, startFakeOpenFga, startTestJwks, startTestPostgres } from "@outer-pale/chassis-testing";
import type { FakeOpenFga, TestJwks, TestPostgres } from "@outer-pale/chassis-testing";
import { authz, revokeKey } from "../src/index.js";
import type { Authz } from "../src/index.js";
import { grantClients, startGrantStubs } from "./grant-stubs.js";
import type { GrantStubs } from "./grant-stubs.js";
import { KEY, MODEL, STORE } from "./rig.js";

const AUDIENCE = "sample";
const SUB = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";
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

const g = (trx: unknown): EventsTrx => trx as EventsTrx;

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
/** How many times the route's transaction callback ran. */
let opened: number;
/** Make the next transaction throw after the revoke (a request that fails and is retried). */
let failNextTx: boolean;
/** Whether the transaction changes the revoked row. */
let touch: boolean;

const q = (text: string): Promise<string> => pg.admin(text, "sample");
const versionOf = (id: string): Promise<string> => q(`select version from examples where tenant_id = '${tenant}' and id = '${id}'`);
const revokeCalls = () => stubs.calls.filter((c) => c.path === "/v1/revokes");
const ctxFor = (t: string) => ({ caller: { sub: SUB, client_id: "web", tenant: t }, id: randomUUID() });

/** A row in `t` at `version` (one create and version - 1 changes, each with its event). */
async function rowAt(t: string, version: number): Promise<string> {
  let r = await db.tx(ctxFor(t), async (trx) => {
    const created = await g(trx).create(examples, { name: "v1" });
    await g(trx).publish(created, "sample.example.created.v1", { name: "v1" });
    return created;
  });
  const id = String(r.row["id"]);
  while (r.version < version) {
    const at = r.version;
    r = await db.tx(ctxFor(t), async (trx) => {
      const changed = await g(trx).change(examples, id, at, async () => ({ name: `v${at + 1}` }));
      await g(trx).publish(changed, "sample.example.changed.v1", { name: `v${at + 1}` });
      return changed;
    });
  }
  return id;
}

function routes(): RouteDeclaration[] {
  return [
    {
      method: "POST",
      path: "/v1/examples/{id}/unshare",
      auth: "internal",
      callers: "person",
      idempotent: "required",
      schema: {
        params: Type.Object({ id: Type.String() }),
        body: Type.Object({ user: Type.String() }),
        response: { 200: Type.Object({ version: Type.Number() }) },
      },
      handler: async (req, reply) => {
        const { id } = req.params as { id: string };
        const { user } = req.body as { user: string };
        await az.revoke(req, { aggregate: examples, id }, { relation: "can_read", user });
        return db.tx(req, async (trx) => {
          opened += 1;
          if (failNextTx) {
            failNextTx = false;
            throw new Error("the change failed after the revoke");
          }
          let version = ifMatch(req);
          if (touch) {
            const changed = await g(trx).change(examples, id, version, async () => ({ name: "unshared" }));
            await g(trx).publish(changed, "sample.example.changed.v1", { name: "unshared" });
            version = changed.version;
          }
          reply.code(200);
          return { version };
        });
      },
    },
  ];
}

async function build() {
  return http({
    routes: routes(),
    logger: createChassisLogger({ service: "sample", write: () => undefined }),
    auth: { audience: AUDIENCE, issuer: TEST_ISSUER, jwksUrl: jwks.url },
    lifecycle: createLifecycle(),
    db: createIdempotencyStore(db),
  });
}

async function headers(extra: Record<string, string>, t = tenant): Promise<Record<string, string>> {
  return { "x-chassis-internal-token": await mintInternalToken({ aud: AUDIENCE, sub: SUB, tenant: t }, { jwks }), ...extra };
}

const unshare = async (app: Awaited<ReturnType<typeof build>>, id: string, extra: Record<string, string>, t = tenant) =>
  app.inject({ method: "POST", url: `/v1/examples/${id}/unshare`, headers: await headers(extra, t), payload: { user: `user:${OTHER}` } });

beforeAll(async () => {
  [pg, jwks, fga, stubs] = await Promise.all([
    startTestPostgres({ services: ["sample"] }),
    startTestJwks(),
    startFakeOpenFga({ storeId: STORE, modelId: MODEL, presharedKey: KEY }),
    startGrantStubs(),
  ]);
  emptyService = mkdtempSync(join(tmpdir(), "revoke-"));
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
  az = authz({ service: "sample", outbound, settings: { url: fga.url, storeId: STORE, modelId: MODEL }, key: KEY, relations: RELATIONS, model: "src/authz/model.fga", modelSource: MODULE, tokens });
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
  stubs.revokeMode = "ok";
  stubs.onRevoke = undefined;
  opened = 0;
  failNextTx = false;
  touch = true;
});

describe("authz.revoke against Postgres", () => {
  it("revoke: sent at n+1 before the change commits", async () => {
    const id = await rowAt(tenant, 3);
    let versionAtRevoke: Promise<string> | undefined;
    // The stub answers only after this read returns, so it sees the row as it was while the revoke was in flight.
    stubs.onRevoke = () => {
      versionAtRevoke = versionOf(id);
      return versionAtRevoke.then(() => undefined);
    };
    const app = await build();
    const idem = `unshare-${randomUUID()}`;
    const res = await unshare(app, id, { "idempotency-key": idem, "if-match": '"3"', "x-chassis-correlation-id": "op-unshare" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ version: 4 });
    const calls = revokeCalls();
    expect(calls).toHaveLength(1);
    // M18: the request's correlation id goes with the revoke, so permissions' record names the same operation.
    expect(calls[0]?.headers["x-chassis-correlation-id"]).toBe("op-unshare");
    const object = `sample_example:${id}`;
    expect(calls[0]?.body).toMatchObject({ object, relation: "can_read", user: `user:${OTHER}`, version: 4, key: revokeKey(idem, object, "can_read", `user:${OTHER}`) });
    // permissions had the revoke while the row was still at 3: the revoke went first.
    expect(await versionAtRevoke).toBe("3");
    expect(await versionOf(id)).toBe("4");
    await app.close();
  });

  it("revoke-no-if-match-428: no If-Match is 428, no call, the row unchanged", async () => {
    const id = await rowAt(tenant, 2);
    const app = await build();
    const res = await unshare(app, id, { "idempotency-key": `unshare-${randomUUID()}` });
    expect(res.statusCode).toBe(428);
    expect(revokeCalls()).toHaveLength(0);
    expect(opened).toBe(0);
    expect(await versionOf(id)).toBe("2");
    await app.close();
  });

  it("revoke-forged-if-match-412: If-Match of another version is 412, no call, the row unchanged", async () => {
    const id = await rowAt(tenant, 2);
    const app = await build();
    const res = await unshare(app, id, { "idempotency-key": `unshare-${randomUUID()}`, "if-match": '"9"' });
    expect(res.statusCode).toBe(412);
    expect(revokeCalls()).toHaveLength(0);
    expect(opened).toBe(0);
    expect(await versionOf(id)).toBe("2");
    await app.close();
  });

  it("revoke-no-idempotency-key: a revoke route without Idempotency-Key is refused before any call", async () => {
    const id = await rowAt(tenant, 1);
    const app = await build();
    const res = await unshare(app, id, { "if-match": '"1"' });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { code: string }).code).toBe("idempotency-key-required");
    expect(revokeCalls()).toHaveLength(0);
    expect(await versionOf(id)).toBe("1");
    await app.close();
  });

  it("revoke-failed-fails-request: permissions answering 503 fails the request with 503 retryable; the transaction never opens", async () => {
    const id = await rowAt(tenant, 1);
    stubs.revokeMode = "503";
    const app = await build();
    const res = await unshare(app, id, { "idempotency-key": `unshare-${randomUUID()}`, "if-match": '"1"' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: "authz-unavailable", retryable: true });
    expect(revokeCalls()).toHaveLength(1);
    expect(opened).toBe(0);
    expect(await versionOf(id)).toBe("1");
    await app.close();
  });

  it("revoke-refused-fails-request: permissions answering 403 fails the request with 403", async () => {
    const id = await rowAt(tenant, 1);
    stubs.revokeMode = "403";
    const app = await build();
    const res = await unshare(app, id, { "idempotency-key": `unshare-${randomUUID()}`, "if-match": '"1"' });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "forbidden" });
    expect(opened).toBe(0);
    expect(await versionOf(id)).toBe("1");
    await app.close();
  });

  it("revoke-retry-identical: two attempts of the same request send the same key and version", async () => {
    const id = await rowAt(tenant, 2);
    failNextTx = true;
    const app = await build();
    const extra = { "idempotency-key": `unshare-${randomUUID()}`, "if-match": '"2"' };
    const first = await unshare(app, id, extra);
    expect(first.statusCode).toBe(500);
    expect(await versionOf(id)).toBe("2");
    const second = await unshare(app, id, extra);
    expect(second.statusCode).toBe(200);
    const calls = revokeCalls();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body).toEqual(calls[0]?.body);
    expect(calls[0]?.body).toMatchObject({ version: 3 });
    expect(await versionOf(id)).toBe("3");
    await app.close();
  });

  it("revoke-replay-sends-none: a completed request retried with its key replays and sends no revoke", async () => {
    const id = await rowAt(tenant, 1);
    const app = await build();
    const extra = { "idempotency-key": `unshare-${randomUUID()}`, "if-match": '"1"' };
    const first = await unshare(app, id, extra);
    expect(first.statusCode).toBe(200);
    const again = await unshare(app, id, extra);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(revokeCalls()).toHaveLength(1);
    expect(opened).toBe(1);
    expect(await versionOf(id)).toBe("2");
    await app.close();
  });

  it("revoke-untouched-commit-fails: a transaction that does not change the revoked aggregate fails at commit; the revoke stands", async () => {
    const id = await rowAt(tenant, 1);
    touch = false;
    const app = await build();
    const res = await unshare(app, id, { "idempotency-key": `unshare-${randomUUID()}`, "if-match": '"1"' });
    expect(res.statusCode).toBe(500);
    expect(opened).toBe(1);
    expect(revokeCalls()).toHaveLength(1);
    expect(await versionOf(id)).toBe("1");
    expect(await q(`select count(*) from chassis_idempotency where tenant_id = '${tenant}'`)).toBe("0");
    await app.close();
  });

  it("revoke-cross-tenant-404: a row of another tenant answers 404 before any call", async () => {
    const id = await rowAt(tenant, 1);
    const app = await build();
    const res = await unshare(app, id, { "idempotency-key": `unshare-${randomUUID()}`, "if-match": '"1"' }, randomUUID());
    expect(res.statusCode).toBe(404);
    expect(revokeCalls()).toHaveLength(0);
    expect(opened).toBe(0);
    expect(await versionOf(id)).toBe("1");
    await app.close();
  });
});
