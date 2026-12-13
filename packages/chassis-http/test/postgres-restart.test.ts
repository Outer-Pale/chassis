import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createConnection, createServer, type AddressInfo, type Server } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { createDb, migrate } from "@outer-pale/chassis-db";
import { startTestPostgres, type TestPostgres } from "@outer-pale/chassis-testing";
import { http } from "@outer-pale/chassis-http";
import Type from "typebox";
import { auth, authed } from "./helpers.js";

// S5 "Postgres down" (checkpoint-scenarios S5; ADR 0028; 06-04, OUT-332): a service reports not ready while Postgres
// is stopped, and is ready again by itself once Postgres returns, with the same process and pool.

const serviceDir = fileURLToPath(new URL("./fixtures/readiness-db", import.meta.url));
/** How long readiness may take to come back after Postgres accepts connections again. */
const RECOVERY_LIMIT_MS = 15_000;

let pg: TestPostgres;
let containerId: string;
/** The container's published port, which `docker start` may change. */
let upstreamPort: number;
/** A fixed local port in front of the container, so the service keeps one address across the restart. */
let proxy: Server;
let proxyPort: number;

const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8" }).trim();

beforeAll(async () => {
  pg = await startTestPostgres({ services: ["sample"] });
  const settings = { host: pg.host, port: pg.port, poolMax: 4, connectTimeoutMs: 2000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir });
  containerId = docker("ps", "-q", "--filter", `publish=${pg.port}`);
  upstreamPort = pg.port;
  proxy = createServer((socket) => {
    const upstream = createConnection({ host: pg.host, port: upstreamPort });
    socket.pipe(upstream).pipe(socket);
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  proxyPort = (proxy.address() as AddressInfo).port;
}, 180_000);
afterAll(async () => {
  proxy?.close();
  await pg?.stop();
}, 60_000);

describe("Postgres restart (S5 Postgres down, RES-02)", () => {
  it("answers 503 while Postgres is stopped and 200 again after it starts, with no restart of the service", async () => {
    expect(containerId).not.toBe("");
    const lifecycle = createLifecycle();
    const recovering = createDb({
      service: "sample",
      settings: { host: "127.0.0.1", port: proxyPort, poolMax: 4, connectTimeoutMs: 2000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 },
      password: pg.password,
      lifecycle,
      migrations: { serviceDir },
    });
    // A route that reads the database: while Postgres is stopped it answers 503 retryable, not 500 (L26).
    const read = {
      method: "GET" as const,
      path: "/v1/things",
      auth: "internal" as const,
      callers: "person" as const,
      idempotent: "optional" as const,
      schema: { response: { 200: Type.Object({ ok: Type.Boolean() }) } },
      handler: async (request: object) => recovering.tx(request as never, async (trx) => (await trx.selectNoFrom((eb) => eb.val(1).as("n")).executeTakeFirstOrThrow(), { ok: true })),
    };
    const app = await http({ routes: [read], logger: createChassisLogger({ service: "t", write: () => undefined }), auth, lifecycle });
    lifecycle.markReady();
    const readyz = async () => (await app.inject({ method: "GET", url: "/readyz" })).statusCode;
    try {
      expect(await readyz()).toBe(200);

      docker("stop", "-t", "5", containerId);
      try {
        const started = Date.now();
        expect(await readyz()).toBe(503);
        expect(Date.now() - started).toBeLessThan(3000);
        const down = await app.inject({ method: "GET", url: "/v1/things", headers: authed });
        expect(down.statusCode).toBe(503);
        expect(down.json()).toMatchObject({ code: "unavailable", retryable: true });
      } finally {
        docker("start", containerId);
      }
      upstreamPort = Number(docker("port", containerId, "5432/tcp").split("\n")[0]?.split(":").pop());

      const restarted = Date.now();
      let status = await readyz();
      while (status !== 200 && Date.now() - restarted < RECOVERY_LIMIT_MS) {
        await new Promise((r) => setTimeout(r, 250));
        status = await readyz();
      }
      // A crash in the service shows as an unhandled error, which fails the vitest run (the regression this guards).
      expect(status).toBe(200);

      const tenant = randomUUID();
      const n = await recovering.tx({ caller: { tenant } }, async (trx) => (await trx.selectNoFrom((eb) => eb.val(1).as("n")).executeTakeFirstOrThrow()).n);
      expect(Number(n)).toBe(1);
    } finally {
      await app.close();
      await recovering.destroy().catch(() => undefined);
    }
  }, 90_000);
});
