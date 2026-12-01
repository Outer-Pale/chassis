import { fileURLToPath } from "node:url";
import Type from "typebox";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { createDb, createIdempotencyStore, migrate, type Db } from "@outer-pale/chassis-db";
import { mintInternalToken, startTestPostgres, type TestPostgres } from "@outer-pale/chassis-testing";
import { http, setEtag, type IdempotencyStore, type RouteDeclaration } from "@outer-pale/chassis-http";
import { AUDIENCE, auth, jwks } from "./helpers.js";

const Thing = Type.Object({ id: Type.String(), name: Type.String(), version: Type.Number() });
const Err = Type.Object({ error: Type.String() });
const Ok = Type.Object({ ok: Type.Boolean(), refused: Type.Optional(Type.String()) });

const KEY = "key-0123456789abcdef";

let pg: TestPostgres;
let db: Db;

/** One-shot gate: `wait()` resolves after `open()`. */
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait: () => promise };
}

/** Per-test state the routes read: barriers and what the handlers saw. */
const t = {
  entered: gate(),
  release: gate(),
  order: [] as string[],
  runs: 0,
  failNext: false,
  lockInHandler: "",
  lockOutsideTx: "",
  /** The twin's short read waits here, after it has read nothing, until the winner has committed. */
  afterRead: undefined as undefined | (() => Promise<void>),
  readEntered: gate(),
};

const token = (): Promise<string> => mintInternalToken({ aud: AUDIENCE }, { jwks });

/** Runs raw SQL on a `db.tx` handle without importing kysely (a compiled query is plain data). */
async function showSetting(trx: unknown, name: string): Promise<string> {
  const exec = trx as { executeQuery(q: unknown): Promise<{ rows: { v: string }[] }> };
  const r = await exec.executeQuery({ query: { kind: "RawNode" }, queryId: { queryId: "t" }, sql: `select current_setting('${name}') as v`, parameters: [] });
  return r.rows[0]?.v ?? "";
}

function routes(): RouteDeclaration[] {
  return [
    {
      method: "POST",
      path: "/v1/slow",
      auth: "internal",
      callers: "person",
      idempotent: "required",
      schema: { body: Type.Object({ name: Type.String() }), response: { 201: Thing } },
      handler: async (request, reply) => {
        const { name } = request.body as { name: string };
        return db.tx(request, async (trx) => {
          t.runs += 1;
          t.lockInHandler = await showSetting(trx, "lock_timeout");
          const row = (await trx.insertInto("things" as never).values({ tenant_id: request.caller.tenant, name } as never).returningAll().executeTakeFirstOrThrow()) as { id: string; name: string; version: string };
          t.entered.open();
          await t.release.wait();
          reply.code(201).header("location", `/v1/things/${row.id}`);
          setEtag(reply, row.version);
          return { id: row.id, name: row.name, version: Number(row.version) };
        });
      },
    },
    {
      method: "POST",
      path: "/v1/fast",
      auth: "internal",
      callers: "person",
      idempotent: "required",
      schema: { body: Type.Object({ name: Type.String() }), response: { 201: Thing } },
      handler: async (request, reply) => {
        const { name } = request.body as { name: string };
        return db.tx(request, async (trx) => {
          t.runs += 1;
          const row = (await trx.insertInto("things" as never).values({ tenant_id: request.caller.tenant, name } as never).returningAll().executeTakeFirstOrThrow()) as { id: string; name: string; version: string };
          reply.code(201);
          setEtag(reply, row.version);
          return { id: row.id, name: row.name, version: Number(row.version) };
        });
      },
    },
    {
      method: "POST",
      path: "/v1/maybe",
      auth: "internal",
      callers: "person",
      idempotent: "required",
      schema: { body: Type.Object({ n: Type.Number() }), response: { 200: Ok, 409: Err, 500: Err } },
      handler: async (request, reply) => {
        const { n } = request.body as { n: number };
        return db.tx(request, async (trx) => {
          trx.afterCommit(async () => {
            // A separate connection sees the commit: this work runs after it.
            t.order.push(`afterCommit sees ${await pg.admin("select count(*) from chassis_idempotency where response_status is not null", "sample")} stored`);
          });
          t.order.push("handler");
          if (t.failNext) {
            t.failNext = false;
            if (n === 1) throw new Error("boom");
            reply.code(409);
            return { error: "conflict" };
          }
          return { ok: true };
        });
      },
    },
    {
      method: "POST",
      path: "/v1/twice",
      auth: "internal",
      callers: "person",
      idempotent: "required",
      schema: { body: Type.Object({ n: Type.Number() }), response: { 200: Ok } },
      handler: async (request) => {
        await db.tx(request, async () => ({ ok: true }));
        try {
          return await db.tx(request, async () => ({ ok: true }));
        } catch (e) {
          return { ok: false, refused: (e as Error).name };
        }
      },
    },
  ];
}

async function build() {
  const logger = createChassisLogger({ service: "t", write: () => undefined });
  const real = createIdempotencyStore(db);
  const store: IdempotencyStore = {
    ...real,
    async read(scope) {
      const r = await real.read(scope);
      // Hold the twin between its short read and its claim while the other request commits.
      if (t.afterRead !== undefined) await t.afterRead();
      return r;
    },
  };
  const app = await http({ routes: routes(), logger, auth, lifecycle: createLifecycle(), db: store });
  app.addHook("onSend", async (_request, _reply, payload) => {
    t.order.push("response sent");
    return payload;
  });
  return app;
}

const stored = async (): Promise<number> => Number(await pg.admin("select count(*) from chassis_idempotency", "sample"));
const things = async (): Promise<number> => Number(await pg.admin("select count(*) from things", "sample"));

beforeAll(async () => {
  pg = await startTestPostgres({ services: ["sample"] });
  const settings = { host: pg.host, port: pg.port, poolMax: 4, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir: fileURLToPath(new URL("./fixtures/idempotency-db", import.meta.url)) });
  db = createDb({ service: "sample", settings, password: pg.password });
}, 180_000);
afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
}, 60_000);
beforeEach(async () => {
  t.entered = gate();
  t.release = gate();
  t.order = [];
  t.runs = 0;
  t.failNext = false;
  t.lockInHandler = "";
  t.afterRead = undefined;
  t.readEntered = gate();
  await pg.admin("truncate chassis_idempotency, things", "sample");
});

async function post(app: Awaited<ReturnType<typeof build>>, url: string, payload: object, key: string | undefined = KEY) {
  const headers: Record<string, string> = { "x-chassis-internal-token": await token() };
  if (key !== undefined) headers["idempotency-key"] = key;
  return app.inject({ method: "POST", url, headers, payload });
}

describe("idempotency write side (ID-4, ID-5, ID-7)", () => {
  it("tracer: a twin of a running request gets 409 within a second, then the first completes with 201", async () => {
    const app = await build();
    const first = post(app, "/v1/slow", { name: "a" });
    await t.entered.wait();
    const started = Date.now();
    const twin = await post(app, "/v1/slow", { name: "a" });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(twin.statusCode).toBe(409);
    expect(twin.headers["content-type"]).toContain("application/problem+json");
    expect(twin.json()).toMatchObject({ code: "idempotency-in-progress", status: 409, retryable: true });
    expect(t.runs).toBe(1);
    t.release.open();
    const done = await first;
    expect(done.statusCode).toBe(201);
    expect(await stored()).toBe(1);
    expect(await things()).toBe(1);
    // After the first committed, a retry replays it.
    const replay = await post(app, "/v1/slow", { name: "a" });
    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toEqual(done.json());
    await app.close();
  });

  it("lock_timeout inside the handler is the role's own value, not 100ms", async () => {
    const app = await build();
    t.release.open();
    const res = await post(app, "/v1/slow", { name: "a" });
    expect(res.statusCode).toBe(201);
    const outside = await pg.admin("show lock_timeout", "sample");
    expect(t.lockInHandler).not.toBe("100ms");
    expect(t.lockInHandler).toBe(outside);
    await app.close();
  });

  it("23505: a twin that commits between the short read and the claim is answered with the stored 201", async () => {
    const app = await build();
    const winnerDone = gate();
    // The late request has read "nothing stored" and waits; the winner runs to commit; then the late one claims and hits 23505.
    t.afterRead = async () => {
      t.afterRead = undefined;
      t.readEntered.open();
      await winnerDone.wait();
    };
    const late = post(app, "/v1/fast", { name: "a" });
    await t.readEntered.wait();
    const win = await post(app, "/v1/fast", { name: "a" });
    expect(win.statusCode).toBe(201);
    winnerDone.open();
    const replay = await late;
    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toEqual(win.json());
    expect(replay.headers["location"] ?? "").toBe(win.headers["location"] ?? "");
    expect(replay.headers["etag"]).toBe(win.headers["etag"]);
    // The late request's transaction rolled back before its handler ran: one thing, one key.
    expect(t.runs).toBe(1);
    expect(await things()).toBe(1);
    expect(await stored()).toBe(1);
    await app.close();
  });

  it("23505 with a different body is 422 idempotency-key-reused", async () => {
    const app = await build();
    const winnerDone = gate();
    t.afterRead = async () => {
      t.afterRead = undefined;
      t.readEntered.open();
      await winnerDone.wait();
    };
    const late = post(app, "/v1/fast", { name: "b" });
    await t.readEntered.wait();
    const win = await post(app, "/v1/fast", { name: "a" });
    expect(win.statusCode).toBe(201);
    winnerDone.open();
    const res = await late;
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: "idempotency-key-reused", status: 422 });
    expect(await things()).toBe(1);
    await app.close();
  });

  it("ID-5: a handler that throws gives 500, leaves no row, and the same key works again", async () => {
    const app = await build();
    t.failNext = true;
    const bad = await post(app, "/v1/maybe", { n: 1 });
    expect(bad.statusCode).toBe(500);
    expect(await stored()).toBe(0);
    const again = await post(app, "/v1/maybe", { n: 1 });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ ok: true });
    expect(await stored()).toBe(1);
    await app.close();
  });

  it("ID-5: a handler answering 409 leaves no row, and the same key works again", async () => {
    const app = await build();
    t.failNext = true;
    const refused = await post(app, "/v1/maybe", { n: 2 });
    expect(refused.statusCode).toBe(409);
    expect(await stored()).toBe(0);
    const again = await post(app, "/v1/maybe", { n: 2 });
    expect(again.statusCode).toBe(200);
    expect(await stored()).toBe(1);
    await app.close();
  });

  it("ID-7: afterCommit work runs after the commit and before the response leaves", async () => {
    const app = await build();
    const res = await post(app, "/v1/maybe", { n: 3 });
    expect(res.statusCode).toBe(200);
    expect(t.order).toEqual(["handler", "afterCommit sees 1 stored", "response sent"]);
    await app.close();
  });

  it("ID-7: afterCommit work does not run when the handler throws", async () => {
    const app = await build();
    t.failNext = true;
    const res = await post(app, "/v1/maybe", { n: 1 });
    expect(res.statusCode).toBe(500);
    expect(t.order).toEqual(["handler", "response sent"]);
    await app.close();
  });

  it("a second db.tx on one idempotent request is refused", async () => {
    const app = await build();
    const res = await post(app, "/v1/twice", { n: 1 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: false, refused: "SecondTransactionError" });
    await app.close();
  });
});
