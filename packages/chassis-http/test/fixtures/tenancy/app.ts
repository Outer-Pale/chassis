import Type from "typebox";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { createDb, defineAggregate } from "@outer-pale/chassis-db";
import { http, ifMatch, setEtag, type RouteDeclaration } from "@outer-pale/chassis-http";
import { TEST_ISSUER, type ConformanceConnection, type InjectableService, type TestJwks } from "@outer-pale/chassis-testing";

const Example = Type.Object({ id: Type.String(), name: Type.String(), version: Type.Number() });
const examples = defineAggregate({ type: "example", table: "examples" });

type Row = { id: string; name: string; version: string };

/**
 * `good` is a service that does everything the checks want. The others each break one thing:
 * `no-etag` never sends an ETag, `ignores-if-match` changes a row without reading If-Match.
 */
export type AppVariant = "good" | "no-etag" | "ignores-if-match";

/** The routes of a small service over the `examples` table. */
export function exampleRoutes(variant: AppVariant, db: ReturnType<typeof createDb>): RouteDeclaration[] {
  return [
    {
      method: "GET",
      path: "/v1/examples",
      auth: "internal",
      callers: "person",
      idempotent: "optional",
      schema: { response: { 200: Type.Array(Example) } },
      // A query with no where clause: only row-level security keeps it to the caller's tenant.
      handler: (request) =>
        db.tx(request, async (trx) => {
          const rows = (await trx.selectFrom("examples" as never).selectAll().execute()) as Row[];
          return rows.map((r) => ({ id: r.id, name: r.name, version: Number(r.version) }));
        }),
    },
    {
      method: "GET",
      path: "/v1/examples/{id}",
      auth: "internal",
      callers: "person",
      idempotent: "optional",
      schema: { params: Type.Object({ id: Type.String() }), response: { 200: Example } },
      handler: (request, reply) => {
        const { id } = request.params as { id: string };
        return db.tx(request, async (trx) => {
          const row = (await trx.selectFrom("examples" as never).selectAll().where("id" as never, "=", id as never).executeTakeFirst()) as Row | undefined;
          if (row === undefined) throw Object.assign(new Error("not found"), { [Symbol.for("chassis.problem")]: { status: 404, code: "not-found" } });
          if (variant !== "no-etag") setEtag(reply, row.version);
          return { id: row.id, name: row.name, version: Number(row.version) };
        });
      },
    },
    {
      method: "PUT",
      path: "/v1/examples/{id}",
      auth: "internal",
      callers: "person",
      idempotent: "optional",
      schema: { params: Type.Object({ id: Type.String() }), body: Type.Object({ name: Type.String() }), response: { 200: Example } },
      handler: (request, reply) => {
        const { id } = request.params as { id: string };
        const { name } = request.body as { name: string };
        const expected = variant === "ignores-if-match" ? undefined : ifMatch(request);
        return db.tx(request, async (trx) => {
          const version =
            expected ??
            Number(((await trx.selectFrom("examples" as never).select("version" as never).where("id" as never, "=", id as never).executeTakeFirstOrThrow()) as { version: string }).version);
          const changed = await trx.change(examples, id, version, () => ({ name }));
          setEtag(reply, changed.version);
          return { id, name, version: changed.version };
        });
      },
    },
  ];
}

/** Builds the service over `conn` (its `<db>_app` role), the way a real service builds its instance. */
export async function buildExampleService(name: string, jwks: TestJwks, conn: ConformanceConnection, variant: AppVariant = "good"): Promise<InjectableService> {
  const settings = { host: conn.host, port: conn.port, poolMax: 2, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  const db = createDb({ service: name, settings, password: conn.password });
  const app = await http({
    routes: exampleRoutes(variant, db),
    logger: createChassisLogger({ service: name, write: () => undefined }),
    auth: { audience: name, issuer: TEST_ISSUER, jwksUrl: jwks.url },
    lifecycle: createLifecycle(),
  });
  return {
    inject: (options) => app.inject(options as never) as never,
    close: async () => {
      await app.close();
      await db.destroy();
    },
  };
}
