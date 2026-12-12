import type { GrantTrxExtras } from "@outer-pale/chassis-authz";
import { NotFoundError } from "@outer-pale/chassis-db";
import { ifMatch, setEtag, type RouteDeclaration } from "@outer-pale/chassis-http";
import type { EventsTrx } from "@outer-pale/chassis-events";
import Type from "typebox";
import { access, EXAMPLE_TYPE } from "../authz.ts";
import type { DB } from "../db-types.ts";
import { db, examples } from "../db.ts";
import { exampleChanged, exampleCreated, exampleDeleted } from "../events/example.ts";

const Id = Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" });
const Example = Type.Object({ id: Type.String(), name: Type.String(), version: Type.Number() });
const Name = Type.Object({ name: Type.String({ minLength: 1, maxLength: 200 }) });
const Deleted = Type.Object({ id: Type.String(), version: Type.Number() });

/** Row-level security keeps every query to the caller's tenant; no query here names the tenant to read. */
const show = (row: { id: string; name: string; version: string | number | bigint }) => ({
  id: row.id,
  name: row.name,
  version: Number(row.version),
});

/**
 * `GET /v1/examples/{id}`: one example with its version as the strong ETag. Another tenant's row is a 404; a row the caller
 * may not read (`can_read`) is a 403, audited once a minute per person and example.
 */
export const readExample: RouteDeclaration = {
  method: "GET",
  path: "/v1/examples/{id}",
  auth: "internal",
  callers: "person",
  idempotent: "optional",
  schema: { params: Type.Object({ id: Id }), response: { 200: Example } },
  handler: async (request, reply) => {
    const { id } = request.params as { id: string };
    // The check runs before the transaction, so no pool connection is held while OpenFGA answers (chassis ADR 0008 R1).
    await access().requireStored(request, "can_read", { aggregate: examples, id });
    return db().tx(request, async (trx) => {
      const row = await trx.selectFrom("examples").select(["id", "name", "version"]).where("id", "=", id).executeTakeFirst();
      if (row === undefined) throw new NotFoundError("example", id);
      setEtag(reply, row.version);
      return show(row);
    });
  },
};

/**
 * `GET /v1/examples`: the latest 50 examples the caller may read, newest first. OpenFGA lists the ids first (`which`,
 * capped by OpenFGA's list limit), then one short transaction reads those rows, so no check holds a pool connection.
 * OpenFGA returns ids in no set order and may cut the list short, so once a person can read more than that limit the
 * 50 rows come from a subset and the newest can be missing. A service that expects that many replaces this route.
 */
export const listExamples: RouteDeclaration = {
  method: "GET",
  path: "/v1/examples",
  auth: "internal",
  callers: "person",
  idempotent: "optional",
  schema: { response: { 200: Type.Array(Example) } },
  handler: async (request) => {
    const readable = await access().which(request, "can_read", EXAMPLE_TYPE);
    if (readable.length === 0) return [];
    return db().tx(request, async (trx) => {
      const rows = await trx.selectFrom("examples").select(["id", "name", "version"]).where("id", "in", readable).orderBy("id", "desc").limit(50).execute();
      return rows.map(show);
    });
  },
};

/**
 * `PATCH /v1/examples/{id}`: renames an example. Only someone who may change it (`can_change`) can; the check runs before
 * the transaction. `If-Match` is required; a stale version is a 412.
 */
export const changeExample: RouteDeclaration = {
  method: "PATCH",
  path: "/v1/examples/{id}",
  auth: "internal",
  callers: "person",
  idempotent: "optional",
  schema: { params: Type.Object({ id: Id }), body: Name, response: { 200: Example } },
  handler: async (request, reply) => {
    const { id } = request.params as { id: string };
    const { name } = request.body as { name: string };
    const expected = ifMatch(request);
    await access().requireStored(request, "can_change", { aggregate: examples, id });
    return db().tx(request, async (plain) => {
      // createDb does not carry the extension's types, so the handle is cast to the one that has `publish`.
      const trx = plain as EventsTrx<DB>;
      const changed = await trx.change(examples, id, expected, () => ({ name }));
      const body = { id, name, version: changed.version };
      await trx.publish(changed, exampleChanged.type, body);
      setEtag(reply, changed.version);
      return body;
    });
  },
};

/**
 * `DELETE /v1/examples/{id}`: removes an example. Only someone who may change it (`can_change`) can; the check runs before
 * the transaction. `If-Match` is required; a stale version is a 412.
 */
export const deleteExample: RouteDeclaration = {
  method: "DELETE",
  path: "/v1/examples/{id}",
  auth: "internal",
  callers: "person",
  idempotent: "optional",
  schema: { params: Type.Object({ id: Id }), response: { 200: Deleted } },
  handler: async (request) => {
    const { id } = request.params as { id: string };
    const expected = ifMatch(request);
    await access().requireStored(request, "can_change", { aggregate: examples, id });
    return db().tx(request, async (plain) => {
      const trx = plain as EventsTrx<DB>;
      const deleted = await trx.delete(examples, id, expected);
      const body = { id, version: deleted.version };
      await trx.publish(deleted, exampleDeleted.type, body);
      return body;
    });
  },
};

/**
 * `POST /v1/examples`: creates an example, owned by its creator. `Idempotency-Key` is required; a retry replays the stored
 * answer. The owner grant is a command in the same transaction, and is also sent to permissions straight after commit, so
 * the creator can read the example at once (D-13).
 */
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
    return db().tx(request, async (plain) => {
      const trx = plain as EventsTrx<DB> & GrantTrxExtras;
      const created = await trx.create(examples, { name });
      const body = show(created.row as { id: string; name: string; version: string | number | bigint });
      await trx.publish(created, exampleCreated.type, body);
      await trx.grant(created, { relation: "owner" });
      reply.code(201).header("location", `/v1/examples/${body.id}`);
      setEtag(reply, body.version);
      return body;
    });
  },
};

const Person = Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" });

/**
 * `POST /v1/examples/{id}/viewers`: shares an example with another person of the tenant, who may then read it (D-31).
 * Only someone who may share (`can_share`) can; the check runs before the transaction. `If-Match` and `Idempotency-Key`
 * are required. The share is a change of the example (one changed event, Pitfall 4) and a viewer grant in the same
 * transaction: a command on cmd.permissions, and the direct call to permissions after commit (D-13).
 */
export const shareExample: RouteDeclaration = {
  method: "POST",
  path: "/v1/examples/{id}/viewers",
  auth: "internal",
  callers: "person",
  idempotent: "required",
  schema: { params: Type.Object({ id: Id }), body: Type.Object({ user: Person }), response: { 200: Example } },
  handler: async (request, reply) => {
    const { id } = request.params as { id: string };
    const { user } = request.body as { user: string };
    const expected = ifMatch(request);
    await access().requireStored(request, "can_share", { aggregate: examples, id });
    return db().tx(request, async (plain) => {
      const trx = plain as EventsTrx<DB> & GrantTrxExtras;
      const changed = await trx.change(examples, id, expected, () => ({}));
      const body = show(changed.row as { id: string; name: string; version: string | number | bigint });
      await trx.publish(changed, exampleChanged.type, body);
      await trx.grant(changed, { relation: "viewer", user: `user:${user}` });
      setEtag(reply, body.version);
      return body;
    });
  },
};

/**
 * `DELETE /v1/examples/{id}/viewers/{user}`: takes a person's share away (D-31). Only someone who may share can.
 * `If-Match` and `Idempotency-Key` are required. The revoke goes to permissions BEFORE the change (design-checkpoint 4.5):
 * when it fails, the request fails and nothing is stored; a retry with the same key sends the same revoke. The change then
 * moves the example to the version the revoke named.
 */
export const unshareExample: RouteDeclaration = {
  method: "DELETE",
  path: "/v1/examples/{id}/viewers/{user}",
  auth: "internal",
  callers: "person",
  idempotent: "required",
  schema: { params: Type.Object({ id: Id, user: Person }), response: { 200: Example } },
  handler: async (request, reply) => {
    const { id, user } = request.params as { id: string; user: string };
    // The row is read before the check, so an id that does not exist is a 404 and writes no refusal audit.
    await access().requireStored(request, "can_share", { aggregate: examples, id });
    await access().revoke(request, { aggregate: examples, id }, { relation: "viewer", user: `user:${user}` });
    const expected = ifMatch(request);
    return db().tx(request, async (plain) => {
      const trx = plain as EventsTrx<DB>;
      const changed = await trx.change(examples, id, expected, () => ({}));
      const body = show(changed.row as { id: string; name: string; version: string | number | bigint });
      await trx.publish(changed, exampleChanged.type, body);
      setEtag(reply, body.version);
      return body;
    });
  },
};
