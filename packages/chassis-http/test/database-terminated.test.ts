import { fileURLToPath } from "node:url";
import Type from "typebox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { createDb, migrate, type Db } from "@outer-pale/chassis-db";
import { startTestPostgres, type TestPostgres } from "@outer-pale/chassis-testing";
import { http, type RouteDeclaration } from "@outer-pale/chassis-http";
import { auth, authed } from "./helpers.js";

// L26 on a real Postgres: a request whose connection is ended mid-transaction answers 503 retryable, not 500.

const serviceDir = fileURLToPath(new URL("./fixtures/readiness-db", import.meta.url));
let pg: TestPostgres;
let db: Db;

beforeAll(async () => {
  pg = await startTestPostgres({ services: ["sample"] });
  const settings = { host: pg.host, port: pg.port, poolMax: 4, connectTimeoutMs: 2000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir });
  db = createDb({ service: "sample", settings, password: pg.password });
}, 180_000);
afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
}, 60_000);

const route = (handler: RouteDeclaration["handler"]): RouteDeclaration => ({
  method: "GET",
  path: "/v1/things",
  auth: "internal",
  callers: "person",
  idempotent: "optional",
  schema: { response: { 200: Type.Object({ ok: Type.Boolean() }) } },
  handler,
});

async function call(handler: RouteDeclaration["handler"]) {
  const lines: Record<string, unknown>[] = [];
  const logger = createChassisLogger({ service: "t", write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
  const app = await http({ routes: [route(handler)], logger, auth, lifecycle: createLifecycle() });
  try {
    const res = await app.inject({ method: "GET", url: "/v1/things", headers: authed });
    return { status: res.statusCode, body: res.json() as Record<string, unknown>, lines };
  } finally {
    await app.close();
  }
}

describe("a connection ended mid-transaction (L26)", () => {
  it("ended during a statement: 503 retryable, no exception report", async () => {
    const { status, body, lines } = await call(async (request) =>
      db.tx(request as never, async (trx) => {
        await trx.selectNoFrom((eb) => eb.fn("pg_terminate_backend", [eb.fn("pg_backend_pid", [])]).as("x")).execute();
        return { ok: true };
      }),
    );
    expect(status).toBe(503);
    expect(body).toMatchObject({ code: "unavailable", retryable: true });
    expect(lines.filter((l) => l["event"] === "chassis.http.unhandled_error")).toHaveLength(0);
  });

  it("ended between two statements: 503 retryable, no exception report", async () => {
    const { status, body, lines } = await call(async (request) =>
      db.tx(request as never, async (trx) => {
        const { pid } = await trx.selectNoFrom((eb) => eb.fn<number>("pg_backend_pid", []).as("pid")).executeTakeFirstOrThrow();
        // Another session ends this transaction's backend; the next statement finds the client broken.
        await db.session(async (client) => void (await client.query("select pg_terminate_backend($1)", [pid])));
        await new Promise((r) => setTimeout(r, 100));
        await trx.selectNoFrom((eb) => eb.val(1).as("n")).execute();
        return { ok: true };
      }),
    );
    expect(status).toBe(503);
    expect(body).toMatchObject({ code: "unavailable", retryable: true });
    expect(lines.filter((l) => l["event"] === "chassis.http.unhandled_error")).toHaveLength(0);
  });
});
