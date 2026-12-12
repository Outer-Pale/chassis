import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { createDb, migrate, type Db } from "@outer-pale/chassis-db";
import { startTestPostgres, TENANT_A, type TestPostgres } from "@outer-pale/chassis-testing";
import { http } from "@outer-pale/chassis-http";
import { auth } from "./helpers.js";

const serviceDir = fileURLToPath(new URL("./fixtures/readiness-db", import.meta.url));

let pg: TestPostgres;
let settings: { host: string; port: number; poolMax: number; connectTimeoutMs: number; idleInTransactionTimeoutMs: number; defaultStatementTimeoutMs: number };
const dbs: Db[] = [];

/** An app on a fresh lifecycle with `createDb` registering the database check, listening so it is ready. */
async function build(service: string) {
  const lifecycle = createLifecycle();
  const logger = createChassisLogger({ service: "t", write: () => undefined });
  const db = createDb({ service, settings, password: pg.password, lifecycle, migrations: { serviceDir } });
  dbs.push(db);
  const app = await http({ routes: [], logger, auth, lifecycle });
  lifecycle.markReady();
  return { app, db, lifecycle };
}
const readyz = async (app: Awaited<ReturnType<typeof build>>["app"]) => {
  const r = await app.inject({ method: "GET", url: "/readyz" });
  return { status: r.statusCode, body: r.json() as { status: string; failing?: string[] } };
};
const migrateIt = (service: string) => migrate({ service, settings, password: pg.password, serviceDir });

beforeAll(async () => {
  pg = await startTestPostgres({ services: ["sample", "bare"] });
  settings = { host: pg.host, port: pg.port, poolMax: 4, connectTimeoutMs: 2000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrateIt("sample");
}, 180_000);
afterAll(async () => {
  for (const db of dbs) await db.destroy().catch(() => undefined);
  await pg?.stop();
}, 60_000);

describe("readiness tracks the database and both migration tracks (MG-5, MG-6, MG-7)", () => {
  it("tracer: 503 while the last service migration is missing from pgmigrations, 200 once it is applied", async () => {
    const { app } = await build("sample");
    expect((await readyz(app)).status).toBe(200);
    await pg.admin("delete from pgmigrations where name = '0002_more'", "sample");
    const behind = await readyz(app);
    expect(behind.status).toBe(503);
    expect(behind.body.failing).toEqual(["database"]);
    await migrateIt("sample");
    expect(await readyz(app)).toEqual({ status: 200, body: { status: "ready" } });
  });

  it("MG-5 chassis track: 503 without the 0001_idempotency row, 200 with it back", async () => {
    const { app } = await build("sample");
    const row = await pg.admin("delete from chassis_migrations where name = '0001_idempotency' returning run_on", "sample");
    const behind = await readyz(app);
    expect(behind.status).toBe(503);
    expect(behind.body.failing).toEqual(["database"]);
    await pg.admin(`insert into chassis_migrations (name, run_on) values ('0001_idempotency', '${row.split("\n")[0]}')`, "sample");
    expect((await readyz(app)).status).toBe(200);
  });

  it("MG-5 ahead: an extra row in pgmigrations the image does not ship still gives 200", async () => {
    const { app } = await build("sample");
    await pg.admin("insert into pgmigrations (name, run_on) values ('0009_future', now())", "sample");
    try {
      expect((await readyz(app)).status).toBe(200);
    } finally {
      await pg.admin("delete from pgmigrations where name = '0009_future'", "sample");
    }
  });

  it("MG-5 role: the check reads both tables as sample_app", async () => {
    const { app, db } = await build("sample");
    expect((await db.pool.query<{ u: string }>("select current_user as u")).rows[0]?.u).toBe("sample_app");
    await pg.admin("revoke select on pgmigrations from sample_app", "sample");
    try {
      expect((await readyz(app)).status).toBe(503);
    } finally {
      await pg.admin("grant select on pgmigrations to sample_app", "sample");
    }
    expect((await readyz(app)).status).toBe(200);
  });

  it("MG-6: a paused database gives 503 within the bound, and unpausing gives 200 again with the same process and pool", async () => {
    const { app, db } = await build("sample");
    expect((await readyz(app)).status).toBe(200);
    const errors: Error[] = [];
    db.pool.on("error", (e) => errors.push(e));
    const id = execFileSync("docker", ["ps", "-q", "--filter", `publish=${pg.port}`], { encoding: "utf8" }).trim();
    expect(id).not.toBe("");
    execFileSync("docker", ["pause", id]);
    try {
      const started = Date.now();
      const down = await readyz(app);
      expect(Date.now() - started).toBeLessThan(3000);
      expect(down.status).toBe(503);
      expect(down.body.failing).toEqual(["database"]);
    } finally {
      execFileSync("docker", ["unpause", id]);
    }
    let up = await readyz(app);
    for (let i = 0; i < 20 && up.status !== 200; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      up = await readyz(app);
    }
    expect(up.status).toBe(200);
  }, 60_000);

  it("M3: a pool whose every connection is busy in a healthy transaction still answers 200", async () => {
    const { app, db } = await build("sample");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const ctx = { caller: { tenant: TENANT_A } };
    const work = Array.from({ length: settings.poolMax }, () => db.tx(ctx, () => held));
    try {
      while (db.pool.idleCount > 0 || db.pool.totalCount < settings.poolMax) await new Promise((r) => setTimeout(r, 20));
      expect(await readyz(app)).toEqual({ status: 200, body: { status: "ready" } });
      expect(db.pool.waitingCount).toBe(0);
    } finally {
      release();
      await Promise.all(work);
    }
  });

  it("MG-7: a service started on an empty database runs no migration and answers 503", async () => {
    const { app } = await build("bare");
    const r = await readyz(app);
    expect(r.status).toBe(503);
    expect(r.body.failing).toEqual(["database"]);
    expect(await pg.admin("select to_regclass('public.pgmigrations') is null", "bare")).toBe("t");
    expect(await pg.admin("select to_regclass('public.chassis_migrations') is null", "bare")).toBe("t");
  });

  it("a check that never answers gives 503 within a bounded time", async () => {
    const { app, lifecycle } = await build("sample");
    lifecycle.addReadinessCheck("stuck", () => new Promise<never>(() => undefined));
    const started = Date.now();
    const r = await readyz(app);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(r.status).toBe(503);
    expect(r.body.failing).toEqual(["stuck"]);
  });

  it("draining still answers 503 whatever the checks say", async () => {
    const { app, lifecycle } = await build("sample");
    lifecycle.startDrain();
    expect(await readyz(app)).toEqual({ status: 503, body: { status: "not ready" } });
  });
});
