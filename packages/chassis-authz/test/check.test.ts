import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createOutbound } from "@outer-pale/chassis-core";
import { MESSAGE_CONTEXT, events } from "@outer-pale/chassis-events";
import { authz } from "../src/index.js";
import { openFgaHttp } from "../src/openfga-http.js";
import { KEY, MODEL, MODULE, RELATIONS, STORE, obj, problemOf, request, rig } from "./rig.js";
import type { Rig } from "./rig.js";

const rigs: Rig[] = [];
const make = async (options?: Parameters<typeof rig>[0]): Promise<Rig> => {
  const r = await rig(options);
  rigs.push(r);
  return r;
};
afterEach(async () => {
  await Promise.all(rigs.splice(0).map((r) => r.stop()));
});

const body = (r: Rig, n = 0): Record<string, unknown> => r.fake.requests()[n]?.body as Record<string, unknown>;

describe("check: tracer", () => {
  it("can asks OpenFGA through the outbound client", async () => {
    const r = await make({ tuples: [["user:P", "can_read", "sample_example:1"]] });
    expect(await r.authz.can(request(), "can_read", obj("1"))).toBe(true);
    const calls = r.fake.requests();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe(`/stores/${STORE}/check`);
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(body(r)).toMatchObject({
      tuple_key: { user: "user:P", relation: "can_read", object: "sample_example:1" },
      consistency: "MINIMIZE_LATENCY",
      authorization_model_id: MODEL,
    });
  });
});

describe("check: rules", () => {
  it("subject: the user is the token's sub and no function takes a subject", async () => {
    const r = await make({ tuples: [["user:P", "can_read", "sample_example:1"]] });
    expect(r.authz.can.length).toBe(3);
    expect(await r.authz.can(request("Q"), "can_read", obj("1"))).toBe(false);
    expect(body(r)).toMatchObject({ tuple_key: { user: "user:Q" } });
  });

  it("cross-tenant: another tenant's object is denied with no call", async () => {
    const r = await make({ tuples: [["user:P", "can_read", "sample_example:1"]] });
    expect(await r.authz.can(request("P", "t1"), "can_read", obj("1", "t2"))).toBe(false);
    expect(r.fake.requests()).toHaveLength(0);
  });

  it("consistency-sensitive: a sensitive relation reads at higher consistency", async () => {
    const r = await make();
    await r.authz.can(request(), "can_delete", obj("1"));
    expect(body(r)).toMatchObject({ consistency: "HIGHER_CONSISTENCY" });
  });

  it("consistency-after-write: after markWrite checks read at higher consistency and earlier answers are forgotten", async () => {
    const r = await make();
    const req = request();
    await r.authz.can(req, "can_read", obj("1"));
    r.authz.markWrite(req);
    await r.authz.can(req, "can_read", obj("1"));
    expect(r.fake.requests()).toHaveLength(2);
    expect(body(r, 0)).toMatchObject({ consistency: "MINIMIZE_LATENCY" });
    expect(body(r, 1)).toMatchObject({ consistency: "HIGHER_CONSISTENCY" });
    await r.authz.can(request(), "can_read", obj("2"));
    expect(body(r, 2)).toMatchObject({ consistency: "MINIMIZE_LATENCY" });
  });

  it("memo: one call for two identical checks in a request, another for a second request", async () => {
    const r = await make({ tuples: [["user:P", "can_read", "sample_example:1"]] });
    const req = request();
    expect(await Promise.all([r.authz.can(req, "can_read", obj("1")), r.authz.can(req, "can_read", obj("1"))])).toEqual([true, true]);
    expect(await r.authz.can(req, "can_read", obj("1"))).toBe(true);
    expect(r.fake.requests()).toHaveLength(1);
    await r.authz.can(request(), "can_read", obj("1"));
    expect(r.fake.requests()).toHaveLength(2);
  });

  it("memo per relation (M37, S04): a yes for can_read is not reused for can_delete on the same object", async () => {
    const r = await make({ tuples: [["user:P", "can_read", "sample_example:1"]] });
    const req = request();
    expect(await r.authz.can(req, "can_read", obj("1"))).toBe(true);
    expect(await r.authz.can(req, "can_delete", obj("1"))).toBe(false);
    expect(r.fake.requests()).toHaveLength(2);
  });

  it("fail-closed-503: a 503, a hang and a malformed body are each a 503 that is retryable", async () => {
    const r = await make();
    for (const kind of ["503", "malformed"] as const) {
      r.fake.failNext(1, kind);
      expect(await problemOf(r.authz.can(request(), "can_read", obj(`a-${kind}`)))).toEqual({ status: 503, retryable: true, code: "authz-unavailable" });
    }
    r.fake.failNext(1, "hang");
    expect(await problemOf(r.authz.can(request("P", "t1", { budgetMs: 300 }), "can_read", obj("hang")))).toMatchObject({ status: 503, retryable: true });
  });

  it("fail-closed-shape: a 200 whose body is not { allowed: boolean } is never an allow", async () => {
    for (const answer of ['{"allowed":"yes"}', "{}", '{"allowed":1}', "[]"]) {
      const server = createServer((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(answer));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const outbound = createOutbound({ targets: { openfga: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } }, report: () => {} });
      try {
        const http = openFgaHttp({ outbound, storeId: STORE, modelId: MODEL, key: KEY });
        await expect(http.check({ user: "user:P", relation: "can_read", object: "sample_example:1" }, "MINIMIZE_LATENCY", 1_000)).rejects.toMatchObject({
          problem: { status: 503, retryable: true },
        });
      } finally {
        await outbound.close();
        server.close();
      }
    }
    // A status that is not 200 is not an answer either (the fake answers 404 for a store it does not serve).
    const r = await make();
    const http = openFgaHttp({ outbound: r.outbound, storeId: "other", modelId: MODEL, key: KEY });
    await expect(http.check({ user: "user:P", relation: "can_read", object: "sample_example:1" }, "MINIMIZE_LATENCY", 1_000)).rejects.toMatchObject({
      problem: { status: 503, retryable: true },
    });
  });

  it("fail-closed-breaker: with the openfga breaker open, can throws 503 and the fake records no call", async () => {
    const r = await make({ minimumRps: 0.2 });
    r.fake.failNext(2, "503");
    for (const id of ["x1", "x2"]) await problemOf(r.authz.can(request(), "can_read", obj(id)));
    expect(r.fake.requests()).toHaveLength(2);
    expect(await problemOf(r.authz.can(request(), "can_read", obj("x3")))).toEqual({ status: 503, retryable: true, code: "authz-unavailable" });
    expect(r.fake.requests()).toHaveLength(2);
  });

  it("undeclared-relation-startup: a module relation that is not declared, and a declared one the module lacks, are each listed", () => {
    const base = { service: "sample", outbound: undefined as never, settings: { url: "http://x", storeId: "s", modelId: "m" }, key: "k", model: "m.fga" };
    expect(() => authz({ ...base, relations: RELATIONS.slice(0, 1), modelSource: MODULE })).toThrow(/sample_example#can_delete, which is not declared/);
    expect(() => authz({ ...base, relations: [...RELATIONS, { type: "sample_example", relation: "can_share", sensitive: false }], modelSource: MODULE })).toThrow(
      /sample_example#can_share is declared but the model does not define it/,
    );
    let message = "";
    try {
      authz({ ...base, relations: [{ type: "sample_example", relation: "ghost", sensitive: false }], modelSource: MODULE });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/3 problem\(s\)/);
  });

  it("base-relation-startup: a declared relation may come from the base module, and one in neither module is still refused", () => {
    const base = { service: "sample", outbound: {} as never, settings: { url: "http://x", storeId: STORE, modelId: MODEL }, key: KEY, model: "src/authz/model.fga", modelSource: MODULE };
    const baseSource = "module base\ntype tenant\n  relations\n    define member: [user]\n    define admin: [user]\n";
    const admin = { type: "tenant", relation: "admin", sensitive: true };
    // The base also defines tenant#member: a service declares only the base relations it uses.
    expect(() => authz({ ...base, relations: [...RELATIONS, admin], baseSource })).not.toThrow();
    expect(() => authz({ ...base, relations: [...RELATIONS, admin] })).toThrow(/tenant#admin is declared but the model does not define it/);
    expect(() => authz({ ...base, relations: [...RELATIONS, { ...admin, relation: "admn" }], baseSource })).toThrow(/tenant#admn is declared but the model does not define it/);
    expect(() => authz({ ...base, relations: RELATIONS.slice(0, 1), baseSource })).toThrow(/sample_example#can_delete, which is not declared/);
  });

  it("undeclared-relation-call: can with an undeclared pair throws", async () => {
    const r = await make();
    await expect(r.authz.can(request(), "can_share", obj("1"))).rejects.toThrow(/not declared/);
    await expect(r.authz.can(request(), "can_read", obj("1", "t1", "other_type"))).rejects.toThrow(/not declared/);
    expect(r.fake.requests()).toHaveLength(0);
  });

  it("message-subject: app_user is the ce_authid, a service_account is denied with no call", async () => {
    const r = await make({ tuples: [["user:P", "can_read", "sample_example:1"]] });
    const message = (type: string, id: string): object => ({ caller: { tenant: "t1" }, [MESSAGE_CONTEXT]: { id: "e1", correlationId: "c1", actor: { type, id } } });
    expect(await r.authz.can(message("app_user", "P"), "can_read", obj("1"))).toBe(true);
    expect(body(r)).toMatchObject({ tuple_key: { user: "user:P" } });
    expect(await r.authz.can(message("service_account", "svc:sample"), "can_read", obj("1"))).toBe(false);
    expect(r.fake.requests()).toHaveLength(1);
  });

  it("no-caller: a request without a verified caller is denied with no call", async () => {
    const r = await make();
    expect(await r.authz.can({}, "can_read", obj("1"))).toBe(false);
    expect(r.fake.requests()).toHaveLength(0);
  });

  it("write: sends on_duplicate ignore and on_missing ignore", async () => {
    const r = await make();
    const http = openFgaHttp({ outbound: r.outbound, storeId: STORE, modelId: MODEL, key: KEY });
    const t = { user: "user:P", relation: "can_read", object: "sample_example:9" };
    await http.write({ writes: [t], deletes: [t] }, 1_000);
    expect(body(r)).toMatchObject({ writes: { on_duplicate: "ignore" }, deletes: { on_missing: "ignore" } });
  });
});

describe("require (stub database)", () => {
  /** A `db.tx` stand-in: records each context and hands the callback a trx with `audit`. */
  function stubDb() {
    const txs: { ctx: Record<string | symbol, unknown>; audits: unknown[][] }[] = [];
    const db = {
      tx: async (ctx: Record<string | symbol, unknown>, fn: (trx: unknown) => Promise<unknown>) => {
        const entry = { ctx, audits: [] as unknown[][] };
        txs.push(entry);
        return fn({ audit: async (...args: unknown[]) => void entry.audits.push(args) });
      },
    };
    return { db: db as never, txs };
  }

  it("require-allowed: returns and writes nothing", async () => {
    const r = await make({ tuples: [["user:P", "can_read", "sample_example:1"]] });
    const s = stubDb();
    r.authz.useDb(s.db);
    await r.authz.require(request(), "can_read", obj("1"));
    expect(s.txs).toHaveLength(0);
  });

  it("require-403: a refusal is audited in a fresh context, then answers 403 forbidden", async () => {
    const r = await make();
    const s = stubDb();
    r.authz.useDb(s.db);
    const hooks = Symbol.for("chassis.tx.hooks");
    const deadline = Symbol.for("chassis.deadline");
    const req = request("P", "t1", { id: "req-1", correlationId: "corr-1", [hooks]: { used: true }, [deadline]: Date.now() + 1_000 });
    const err = await r.authz.require(req, "can_read", obj("1")).catch((e: unknown) => e);
    expect(await problemOf(Promise.reject(err))).toMatchObject({ status: 403, code: "forbidden" });
    expect((err as Record<symbol, unknown>)[Symbol.for("chassis.finalRefusal")]).toBeUndefined();
    expect(s.txs).toHaveLength(1);
    const ctx = s.txs[0]!.ctx;
    expect(ctx).not.toBe(req);
    expect(ctx[hooks]).toBeUndefined();
    expect(ctx[deadline]).toBe((req as Record<symbol, unknown>)[deadline]);
    expect(ctx).toMatchObject({ caller: { sub: "P", tenant: "t1" }, id: "req-1", correlationId: "corr-1" });
    expect(s.txs[0]!.audits).toEqual([["refusal", 1, { action: "can_read", object: "sample_example:1", reason: "denied" }]]);
  });

  it("require-reason: another tenant's object is recorded as other-tenant", async () => {
    const r = await make();
    const s = stubDb();
    r.authz.useDb(s.db);
    await r.authz.require(request(), "can_read", obj("1", "t2")).catch(() => undefined);
    expect(s.txs[0]!.audits[0]![2]).toMatchObject({ reason: "other-tenant" });
  });

  it("require-message: a refusal in a message handler is final and audited with the record's context", async () => {
    const r = await make();
    const s = stubDb();
    r.authz.useDb(s.db);
    const message = { id: "e1", correlationId: "c1", actor: { type: "app_user", id: "P" } };
    const ctx = { caller: { tenant: "t1" }, [MESSAGE_CONTEXT]: message };
    const err = await r.authz.require(ctx, "can_read", obj("1")).catch((e: unknown) => e);
    expect((err as Record<symbol, unknown>)[Symbol.for("chassis.finalRefusal")]).toBe(true);
    expect(await problemOf(Promise.reject(err))).toMatchObject({ status: 403 });
    expect(s.txs[0]!.ctx[MESSAGE_CONTEXT]).toBe(message);
  });

  it("require-window: a second refusal of the same triple writes nothing", async () => {
    const r = await make();
    const s = stubDb();
    r.authz.useDb(s.db);
    await r.authz.require(request(), "can_read", obj("1")).catch(() => undefined);
    await r.authz.require(request(), "can_read", obj("1")).catch(() => undefined);
    expect(s.txs).toHaveLength(1);
  });

  it("require-no-db: a refusal before useDb is an error, not a silent 403", async () => {
    const r = await make();
    await expect(r.authz.require(request(), "can_read", obj("1"))).rejects.toThrow(/useDb/);
  });

  it("eventsOptions: declares <svc>.audit.refusal.v1 with action, object and reason", async () => {
    const r = await make();
    expect(r.authz.eventsOptions.audits).toHaveLength(1);
    expect(r.authz.eventsOptions.audits[0]).toMatchObject({
      type: "sample.audit.refusal.v1",
      major: 1,
      rev: 1,
      schema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", required: ["action", "object", "reason"] },
    });
    expect(r.authz.eventsOptions.audits[0]!.schema).not.toHaveProperty("additionalProperties");
    // events(...) takes the fragment next to the discard type it declares itself.
    const ev = events({ service: "sample", schemaBase: "https://schemas.example.test", aggregates: ["example"], types: [], ...r.authz.eventsOptions });
    expect(ev.declaration.audits?.map((a) => a.type).sort()).toEqual(["sample.audit.discard.v1", "sample.audit.refusal.v1"]);
  });
});
