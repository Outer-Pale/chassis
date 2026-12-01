import { fileURLToPath } from "node:url";
import Type from "typebox";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { createDb, createIdempotencyStore, migrate, type Db } from "@outer-pale/chassis-db";
import { mintInternalToken, startTestPostgres, type TestPostgres } from "@outer-pale/chassis-testing";
import { http, setEtag, type RouteDeclaration } from "@outer-pale/chassis-http";
import { AUDIENCE, auth, jwks } from "./helpers.js";

const Thing = Type.Object({ id: Type.String(), name: Type.String(), version: Type.Number() });
const Echo = Type.Object({ id: Type.String(), q: Type.Optional(Type.String()), n: Type.Number() });
const Err = Type.Object({ error: Type.String() });

const TENANT_A = "22222222-2222-4222-8222-222222222222";
const TENANT_B = "33333333-3333-4333-8333-333333333333";
const KEY = "key-0123456789abcdef";

let pg: TestPostgres;
let db: Db;
const calls = { create: 0, echo: 0, fail: 0, maybe: 0 };

const token = (claims: { sub?: string; client_id?: string; tenant?: string } = {}): Promise<string> =>
  mintInternalToken({ aud: AUDIENCE, ...claims }, { jwks });

function routes(): RouteDeclaration[] {
  return [
    {
      method: "POST",
      path: "/v1/things",
      auth: "internal",
      callers: "person",
      idempotent: "required",
      schema: { body: Type.Object({ name: Type.String() }), response: { 201: Thing } },
      handler: async (request, reply) => {
        calls.create += 1;
        const { name } = request.body as { name: string };
        // The value the transaction returns is what is stored, so it is what is sent.
        return db.tx(request, async (trx) => {
          const row = (await trx.insertInto("things" as never).values({ tenant_id: request.caller.tenant, name } as never).returningAll().executeTakeFirstOrThrow()) as { id: string; name: string; version: string };
          reply.code(201).header("location", `/v1/things/${row.id}`);
          setEtag(reply, row.version);
          return { id: row.id, name: row.name, version: Number(row.version) };
        });
      },
    },
    {
      method: "POST",
      path: "/v1/echo/{id}",
      auth: "internal",
      callers: "person",
      idempotent: "required",
      schema: {
        params: Type.Object({ id: Type.String() }),
        query: Type.Object({ q: Type.Optional(Type.String()) }),
        body: Type.Object({ n: Type.Number(), extra: Type.Optional(Type.Number()) }),
        response: { 200: Echo },
      },
      handler: async (request) => {
        calls.echo += 1;
        const { id } = request.params as { id: string };
        const { q } = request.query as { q?: string };
        const { n } = request.body as { n: number };
        return db.tx(request, async () => ({ id, ...(q === undefined ? {} : { q }), n }));
      },
    },
    {
      method: "POST",
      path: "/v1/other",
      auth: "internal",
      callers: "person",
      idempotent: "required",
      schema: { body: Type.Object({ n: Type.Number() }), response: { 200: Err } },
      handler: async (request) => {
        calls.maybe += 1;
        return db.tx(request, async () => ({ error: "none" }));
      },
    },
    {
      method: "POST",
      path: "/v1/fail",
      auth: "internal",
      callers: "person",
      idempotent: "required",
      schema: { body: Type.Object({ n: Type.Number() }), response: { 200: Err, 400: Err } },
      handler: async (request, reply) => {
        calls.fail += 1;
        return db.tx(request, async () => {
          reply.code(400);
          return { error: "refused" };
        });
      },
    },
    {
      method: "POST",
      path: "/v1/optional",
      auth: "internal",
      callers: "person",
      idempotent: "optional",
      schema: { body: Type.Object({ n: Type.Number() }), response: { 200: Err } },
      handler: async (request) => {
        calls.maybe += 1;
        return db.tx(request, async () => ({ error: "none" }));
      },
    },
  ];
}

async function build() {
  const logger = createChassisLogger({ service: "t", write: () => undefined });
  return http({ routes: routes(), logger, auth, lifecycle: createLifecycle(), db: createIdempotencyStore(db) });
}

const stored = async (): Promise<number> => Number(await pg.admin("select count(*) from chassis_idempotency", "sample"));

beforeAll(async () => {
  pg = await startTestPostgres({ services: ["sample"] });
  const settings = { host: pg.host, port: pg.port, poolMax: 2, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir: fileURLToPath(new URL("./fixtures/idempotency-db", import.meta.url)) });
  db = createDb({ service: "sample", settings, password: pg.password });
}, 180_000);
afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
}, 60_000);
beforeEach(async () => {
  calls.create = calls.echo = calls.fail = calls.maybe = 0;
  await pg.admin("truncate chassis_idempotency", "sample");
});

interface Send {
  url: string;
  payload: unknown;
  key?: string | undefined;
  token?: string;
}
async function post(app: Awaited<ReturnType<typeof build>>, s: Send) {
  const headers: Record<string, string> = { "x-chassis-internal-token": s.token ?? (await token()) };
  if (s.key !== undefined) headers["idempotency-key"] = s.key;
  return app.inject({ method: "POST", url: s.url, headers, payload: s.payload as object });
}

describe("idempotency read side (ID-3, tracer)", () => {
  it("tracer: a retried 201 create replays status, body, ETag, Location and Content-Type; the handler ran once", async () => {
    const app = await build();
    const first = await post(app, { url: "/v1/things", payload: { name: "a" }, key: KEY });
    expect(first.statusCode).toBe(201);
    const again = await post(app, { url: "/v1/things", payload: { name: "a" }, key: KEY });
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(first.json());
    for (const h of ["etag", "location", "content-type"]) expect(again.headers[h]).toBe(first.headers[h]);
    expect(again.headers["etag"]).toBe('"1"');
    expect(calls.create).toBe(1);
    expect(await stored()).toBe(1);
    // The row and the stored response are one transaction: exactly one thing exists.
    expect(await pg.admin("select count(*) from things", "sample")).toBe("1");
    await app.close();
  });

  it("the same key with a different body is 422 idempotency-key-reused", async () => {
    const app = await build();
    await post(app, { url: "/v1/echo/a1", payload: { n: 1 }, key: KEY });
    const res = await post(app, { url: "/v1/echo/a1", payload: { n: 2 }, key: KEY });
    expect(res.statusCode).toBe(422);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    expect(res.json()).toMatchObject({ code: "idempotency-key-reused", status: 422 });
    expect(calls.echo).toBe(1);
    await app.close();
  });

  it("a different query gives 422", async () => {
    const app = await build();
    await post(app, { url: "/v1/echo/a1?q=x", payload: { n: 1 }, key: KEY });
    const res = await post(app, { url: "/v1/echo/a1?q=y", payload: { n: 1 }, key: KEY });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: "idempotency-key-reused" });
    await app.close();
  });

  it("a different path parameter gives 422 (same route template, same key)", async () => {
    const app = await build();
    await post(app, { url: "/v1/echo/a1", payload: { n: 1 }, key: KEY });
    const res = await post(app, { url: "/v1/echo/a2", payload: { n: 1 }, key: KEY });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: "idempotency-key-reused" });
    await app.close();
  });

  it("bodies equal after key sorting replay: canonical hash", async () => {
    const app = await build();
    const a = await post(app, { url: "/v1/echo/a1", payload: { n: 1, extra: 2 }, key: KEY });
    const b = await app.inject({
      method: "POST",
      url: "/v1/echo/a1",
      headers: { "x-chassis-internal-token": await token(), "idempotency-key": KEY, "content-type": "application/json" },
      payload: '{ "extra": 2,   "n": 1 }',
    });
    expect(b.statusCode).toBe(200);
    expect(b.json()).toEqual(a.json());
    expect(calls.echo).toBe(1);
    await app.close();
  });
});

describe("Idempotency-Key rules (ID-6)", () => {
  it("a required route with no key is 400 idempotency-key-required and the handler does not run", async () => {
    const app = await build();
    const res = await post(app, { url: "/v1/echo/a1", payload: { n: 1 } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "idempotency-key-required", status: 400 });
    expect(calls.echo).toBe(0);
    await app.close();
  });

  it.each(["short", "has space in it 0123456789", "bad/slash-0123456789ab", `${"k".repeat(129)}`])("a malformed key %j is 400 bad-request naming the header", async (key) => {
    const app = await build();
    const res = await post(app, { url: "/v1/echo/a1", payload: { n: 1 }, key });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { code: string; detail: string };
    expect(body.code).toBe("bad-request");
    expect(body.detail).toContain("Idempotency-Key");
    expect(calls.echo).toBe(0);
    await app.close();
  });

  it("an optional route with no key runs the handler and stores nothing", async () => {
    const app = await build();
    const res = await post(app, { url: "/v1/optional", payload: { n: 1 } });
    expect(res.statusCode).toBe(200);
    expect(calls.maybe).toBe(1);
    expect(await stored()).toBe(0);
    await app.close();
  });

  it("an optional route with a key replays", async () => {
    const app = await build();
    await post(app, { url: "/v1/optional", payload: { n: 1 }, key: KEY });
    const again = await post(app, { url: "/v1/optional", payload: { n: 1 }, key: KEY });
    expect(again.statusCode).toBe(200);
    expect(calls.maybe).toBe(1);
    await app.close();
  });
});

describe("scope of a key (ID-2, T-03-44)", () => {
  const send = (app: Awaited<ReturnType<typeof build>>, t: string, url = "/v1/echo/a1") => post(app, { url, payload: { n: 1 }, key: KEY, token: t });

  it("another sub is a new key", async () => {
    const app = await build();
    await send(app, await token());
    await send(app, await token({ sub: "44444444-4444-4444-8444-444444444444" }));
    expect(calls.echo).toBe(2);
    expect(await stored()).toBe(2);
    await app.close();
  });

  it("another client_id is a new key", async () => {
    const app = await build();
    await send(app, await token());
    await send(app, await token({ client_id: "other-client" }));
    expect(calls.echo).toBe(2);
    await app.close();
  });

  it("another route is a new key", async () => {
    const app = await build();
    await post(app, { url: "/v1/optional", payload: { n: 1 }, key: KEY });
    await post(app, { url: "/v1/other", payload: { n: 1 }, key: KEY });
    expect(calls.maybe).toBe(2);
    expect(await pg.admin("select count(distinct route) from chassis_idempotency", "sample")).toBe("2");
    await app.close();
  });

  it("another tenant is a new key", async () => {
    const app = await build();
    await send(app, await token({ tenant: TENANT_A }));
    await send(app, await token({ tenant: TENANT_B }));
    expect(calls.echo).toBe(2);
    expect(await pg.admin("select string_agg(tenant_id, ',' order by tenant_id) from chassis_idempotency", "sample")).toBe(`${TENANT_A},${TENANT_B}`);
    await app.close();
  });

  it("a service-context caller is stored as svc:<name> in caller_sub and client_id", async () => {
    const app = await build();
    await send(app, await token({ sub: "svc:sample", client_id: "svc:sample" }));
    expect(await pg.admin("select caller_sub || '|' || client_id from chassis_idempotency", "sample")).toBe("svc:sample|svc:sample");
    await app.close();
  });
});

describe("only a 2xx is stored (ID-5, T-03-48)", () => {
  it("a handler answering 400 stores nothing and a retry runs the handler again", async () => {
    const app = await build();
    const first = await post(app, { url: "/v1/fail", payload: { n: 1 }, key: KEY });
    expect(first.statusCode).toBe(400);
    expect(await stored()).toBe(0);
    const again = await post(app, { url: "/v1/fail", payload: { n: 1 }, key: KEY });
    expect(again.statusCode).toBe(400);
    expect(calls.fail).toBe(2);
    await app.close();
  });

  it("a handler that throws stores nothing, and its change rolls back", async () => {
    const logger = createChassisLogger({ service: "t", write: () => undefined });
    const app = await http({
      routes: [
        {
          method: "POST",
          path: "/v1/boom",
          auth: "internal",
          callers: "person",
          idempotent: "required",
          schema: { body: Type.Object({ n: Type.Number() }), response: { 200: Err } },
          handler: async (request) =>
            db.tx(request, async (trx) => {
              await trx.insertInto("things" as never).values({ tenant_id: request.caller.tenant, name: "boom" } as never).execute();
              throw Object.assign(new Error("no"), { [Symbol.for("chassis.problem")]: { status: 409, code: "conflict" } });
            }),
        },
      ],
      logger,
      auth,
      lifecycle: createLifecycle(),
      db: createIdempotencyStore(db),
    });
    const before = await pg.admin("select count(*) from things", "sample");
    const res = await post(app as never, { url: "/v1/boom", payload: { n: 1 }, key: KEY });
    expect(res.statusCode).toBe(409);
    expect(await stored()).toBe(0);
    expect(await pg.admin("select count(*) from things", "sample")).toBe(before);
    await app.close();
  });
});
