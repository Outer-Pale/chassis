import { NotFoundError } from "@outer-pale/chassis-db";
import { ifMatch, setEtag, type RouteDeclaration } from "@outer-pale/chassis-http";
import Type from "typebox";
import { db, examples } from "../db.ts";

const Id = Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" });
const Example = Type.Object({ id: Type.String(), name: Type.String(), version: Type.Number() });
const Name = Type.Object({ name: Type.String({ minLength: 1, maxLength: 200 }) });

/** Row-level security keeps every query to the caller's tenant; no query here names the tenant to read. */
const show = (row: { id: string; name: string; version: string | number | bigint }) => ({
  id: row.id,
  name: row.name,
  version: Number(row.version),
});

/** `GET /v1/examples/{id}`: one example with its version as the strong ETag. Another tenant's row is a 404. */
export const readExample: RouteDeclaration = {
  method: "GET",
  path: "/v1/examples/{id}",
  auth: "internal",
  callers: "person",
  idempotent: "optional",
  schema: { params: Type.Object({ id: Id }), response: { 200: Example } },
  handler: (request, reply) => {
    const { id } = request.params as { id: string };
    return db().tx(request, async (trx) => {
      const row = await trx.selectFrom("examples").select(["id", "name", "version"]).where("id", "=", id).executeTakeFirst();
      if (row === undefined) throw new NotFoundError("example", id);
      setEtag(reply, row.version);
      return show(row);
    });
  },
};

/** `GET /v1/examples`: the caller's examples, newest first, at most 50. */
export const listExamples: RouteDeclaration = {
  method: "GET",
  path: "/v1/examples",
  auth: "internal",
  callers: "person",
  idempotent: "optional",
  schema: { response: { 200: Type.Array(Example) } },
  handler: (request) =>
    db().tx(request, async (trx) => {
      const rows = await trx.selectFrom("examples").select(["id", "name", "version"]).orderBy("id", "desc").limit(50).execute();
      return rows.map(show);
    }),
};

/** `PATCH /v1/examples/{id}`: renames an example. `If-Match` is required; a stale version is a 412. */
export const changeExample: RouteDeclaration = {
  method: "PATCH",
  path: "/v1/examples/{id}",
  auth: "internal",
  callers: "person",
  idempotent: "optional",
  schema: { params: Type.Object({ id: Id }), body: Name, response: { 200: Example } },
  handler: (request, reply) => {
    const { id } = request.params as { id: string };
    const { name } = request.body as { name: string };
    const expected = ifMatch(request);
    return db().tx(request, async (trx) => {
      const changed = await trx.change(examples, id, expected, () => ({ name }));
      setEtag(reply, changed.version);
      return { id, name, version: changed.version };
    });
  },
};

/** `POST /v1/examples`: creates an example. `Idempotency-Key` is required; a retry replays the stored answer. */
export const createExample: RouteDeclaration = {
  method: "POST",
  path: "/v1/examples",
  auth: "internal",
  callers: "person",
  idempotent: "required",
  schema: { body: Name, response: { 201: Example } },
  handler: (request, reply) => {
    const { name } = request.body as { name: string };
    // One db.tx per idempotent route: the value it returns is the stored response, so status and headers are set inside it.
    return db().tx(request, async (trx) => {
      const row = await trx
        .insertInto("examples")
        .values({ tenant_id: request.caller.tenant, name })
        .returning(["id", "name", "version"])
        .executeTakeFirstOrThrow();
      reply.code(201).header("location", `/v1/examples/${row.id}`);
      setEtag(reply, row.version);
      return show(row);
    });
  },
};
