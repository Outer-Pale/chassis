import { readFileSync } from "node:fs";
import { join } from "node:path";
import Type from "typebox";
import Value from "typebox/value";
import { describe, expect, it } from "vitest";
import { DeclarationsV1, defineService } from "@outer-pale/chassis-core";
import type { Outbound, OutboundRequest } from "@outer-pale/chassis-core";
import { defineAggregate } from "@outer-pale/chassis-db";
import { authz, revokeKey } from "../src/index.js";
import type { AuthzOptions, GrantTrxExtras } from "../src/index.js";
import { KEY, MODEL, STORE, problemOf } from "./rig.js";

// authz() as a service wires it, with the network and the database stubbed: no Docker.
const SUB = "33333333-3333-4333-8333-333333333333";
const TENANT = "11111111-1111-4111-8111-111111111111";
const IDEM = "revoke-key-0000000001";
const USER = `user:${SUB}`;

const BASE = `module base
type user
type tenant
  relations
    define member: [user]
    define admin: [user]
type floor
  relations
    define tenant: [tenant]
`;

// `people` owns people_organisation#auditor and people_organisation#admin too, so a grant sent to the wrong type would be a declared one.
const PEOPLE_MODULE = `module people
extend type tenant
  relations
    define can_manage_people: admin
type people_organisation
  relations
    define admin: [user]
    define auditor: [user]
`;
const PEOPLE_RELATIONS = [
  { type: "tenant", relation: "admin", sensitive: true },
  { type: "tenant", relation: "can_manage_people", sensitive: true },
  { type: "people_organisation", relation: "admin", sensitive: false },
  { type: "people_organisation", relation: "auditor", sensitive: false },
];
const PEOPLE: Partial<AuthzOptions> = {
  service: "people",
  relations: PEOPLE_RELATIONS,
  modelSource: PEOPLE_MODULE,
  baseSource: BASE,
  types: { organisation: "tenant" },
};
const organisations = defineAggregate({ type: "organisation", table: "organisations" });

type Result = { aggregate: string; table: string; id: string; version: number; op: "create" | "change" | "delete"; published: boolean };

/** `stored` is the row's version in the stubbed database; `null` when there is no row. */
function setup(options: Partial<AuthzOptions>, stored: number | null = 3) {
  const calls: { target: string; path: string; body: Record<string, unknown> }[] = [];
  const outbound: Outbound = {
    async request(target: string, r: OutboundRequest) {
      calls.push({ target, path: r.path, body: JSON.parse(String(r.body)) as Record<string, unknown> });
      return target === "openfga" ? { status: 200, headers: {}, body: Buffer.from('{"allowed":true}') } : { status: 204, headers: {}, body: Buffer.alloc(0) };
    },
    async close() {},
  };
  const az = authz({
    service: "sample",
    relations: [],
    outbound,
    settings: { url: "http://openfga.invalid", storeId: STORE, modelId: MODEL },
    key: KEY,
    model: "src/authz/model.fga",
    modelSource: "",
    tokens: { get: async () => "token" },
    logger: { warn: () => undefined },
    ...options,
  });
  const client = {
    query: async (text: string) => ({ rows: text.startsWith("select version") && stored !== null ? [{ version: String(stored) }] : [] }),
    escapeIdentifier: (s: string) => `"${s}"`,
    release: () => undefined,
  };
  az.useDb({ pool: { connect: async () => client } } as never);

  /** `trx.grant` on a row this transaction made, then its after-commit call. Returns the command's body. */
  const grant = async (aggregate: string, relation: string): Promise<unknown> => {
    const result: Result = { aggregate, table: "t", id: TENANT, version: 1, op: "create", published: true };
    const commands: unknown[] = [];
    const after: (() => Promise<void>)[] = [];
    const trx = {
      command: async (_target: string, _type: string, _key: string, body: unknown) => void commands.push(body),
      afterCommit: (f: () => Promise<void>) => void after.push(f),
    };
    const extras = az.extension.attach(trx as never, request() as never, { results: [result], resultOf: () => result } as never) as unknown as GrantTrxExtras;
    await extras.grant(result as never, { relation });
    for (const f of after) await f();
    expect(commands).toHaveLength(1);
    return commands[0];
  };
  return { az, calls, grant };
}

const request = () => ({ headers: { "idempotency-key": IDEM, "if-match": '"3"' }, caller: { sub: SUB, client_id: "web", tenant: TENANT }, id: "req-1", budgetMs: 2_000 });

describe("authz() with neither types nor baseSource", () => {
  it("no-options-unchanged: grant, revoke and requireStored use <service>_<aggregate> in underscore form", async () => {
    const lines = defineAggregate({ type: "cost-item", table: "cost_items" });
    const object = `line_ledger_cost_item:${TENANT}`;
    const { az, calls, grant } = setup({
      service: "line-ledger",
      relations: [{ type: "line_ledger_cost_item", relation: "owner", sensitive: false }],
      modelSource: "module line_ledger\ntype line_ledger_cost_item\n  relations\n    define owner: [user]\n",
    });
    expect(await grant("cost-item", "owner")).toMatchObject({ object, relation: "owner", user: USER, version: 1 });
    await az.revoke(request(), { aggregate: lines, id: TENANT }, { relation: "owner", user: USER });
    await az.requireStored(request(), "owner", { aggregate: lines, id: TENANT });
    expect(calls.map((c) => c.path)).toEqual(["/v1/grants", "/v1/revokes", `/stores/${STORE}/check`]);
    expect(calls[0]?.body).toMatchObject({ object });
    expect(calls[1]?.body).toMatchObject({ object, version: 4, key: revokeKey(IDEM, object, "owner", USER) });
    expect(calls[2]?.body).toMatchObject({ tuple_key: { object, relation: "owner", user: USER } });
  });
});

describe("authz({ types }) on the whole registration", () => {
  it("named-type-no-fallback: a relation only <service>_<aggregate> has is refused on the named type, with no call", async () => {
    const { az, calls, grant } = setup(PEOPLE);
    const target = { aggregate: organisations, id: TENANT };
    await expect(grant("organisation", "auditor")).rejects.toThrow(/"auditor" on type "tenant" is not declared/);
    await expect(az.revoke(request(), target, { relation: "auditor", user: USER })).rejects.toThrow(/"auditor" on type "tenant" is not declared/);
    await expect(az.requireStored(request(), "auditor", target)).rejects.toThrow(/"auditor" on type "tenant" is not declared/);
    expect(calls).toEqual([]);
    // `admin` is declared on both types: the named one is used.
    expect(await grant("organisation", "admin")).toMatchObject({ object: `tenant:${TENANT}` });
  });

  it("named-type-revoke-commit: the revoke's key covers the named object, and the commit check still matches the aggregate", async () => {
    const { az, calls } = setup(PEOPLE);
    const req = request();
    const object = `tenant:${TENANT}`;
    await az.revoke(req, { aggregate: organisations, id: TENANT }, { relation: "admin", user: USER });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toMatchObject({ object, version: 4, key: revokeKey(IDEM, object, "admin", USER) });
    const commit = (results: Partial<Result>[]) => az.extension.beforeCommit?.({} as never, req as never, { results } as never);
    await expect(commit([])).rejects.toThrow(/was revoked on but not changed/);
    await expect(commit([{ aggregate: "organisation", id: TENANT, op: "change" }])).resolves.toBeUndefined();
  });

  it("named-type-missing-row: requireStored on a row the caller's tenant does not have is 404, and OpenFGA is not asked", async () => {
    const missing = setup(PEOPLE, null);
    const target = { aggregate: organisations, id: "22222222-2222-4222-8222-222222222222" };
    expect(await problemOf(missing.az.requireStored(request(), "can_manage_people", target))).toMatchObject({ status: 404, code: "not-found" });
    expect(missing.calls).toEqual([]);
  });

  it("named-type-inherited-name: an aggregate not in types keeps its own type, even when named like an Object member", async () => {
    const { grant } = setup({
      ...PEOPLE,
      relations: [...PEOPLE_RELATIONS, { type: "people_constructor", relation: "lead", sensitive: false }],
      modelSource: `${PEOPLE_MODULE}type people_constructor\n  relations\n    define lead: [user]\n`,
    });
    expect(await grant("constructor", "lead")).toMatchObject({ object: `people_constructor:${TENANT}` });
  });
});

describe("authz({ baseSource }) at start-up", () => {
  it("base-strict: every declared relation the base does not define on that very type is listed", () => {
    const start = (relation: { type: string; relation: string }, baseSource = BASE) =>
      setup({ ...PEOPLE, baseSource, relations: [...PEOPLE_RELATIONS.slice(1), { ...relation, sensitive: true }] });
    expect(() => start({ type: "tenant", relation: "admin" })).not.toThrow();
    // `admin` exists on tenant only, and the type is misspelt here.
    expect(() => start({ type: "floor", relation: "admin" })).toThrow(/floor#admin is declared but the model does not define it/);
    expect(() => start({ type: "tennant", relation: "admin" })).toThrow(/tennant#admin is declared but the model does not define it/);
    // A relation that is only in a comment is not defined.
    const commented = BASE.replace("    define admin", "    # define admin");
    expect(() => start({ type: "tenant", relation: "admin" }, commented)).toThrow(/tenant#admin is declared but the model does not define it/);
    // The base does not excuse the service's own module: its relations still need a declaration, and both problems are listed.
    expect(() => setup({ ...PEOPLE, relations: [{ type: "tenant", relation: "admn", sensitive: true }, ...PEOPLE_RELATIONS.slice(2)] })).toThrow(
      /2 problem\(s\)[\s\S]*tenant#can_manage_people, which is not declared[\s\S]*tenant#admn is declared/,
    );
  });

  it("template-base: the template's copy of base.fga defines tenant#admin for a service that declares it", () => {
    const text = readFileSync(join(import.meta.dirname, "../../../template/services/{{name}}/test/authz/base.fga"), "utf8");
    expect(() => setup({ ...PEOPLE, baseSource: text })).not.toThrow();
    // Editors on Windows save CRLF.
    expect(() => setup({ ...PEOPLE, baseSource: text.replaceAll("\n", "\r\n") })).not.toThrow();
  });

  it("base-relation-declaration: a relation from the base reaches the service's exported declarations, which stay valid", () => {
    const { az } = setup(PEOPLE);
    const declarations = defineService({
      name: "people",
      config: { schema: Type.Object({}), file: "unused.yaml" },
      http: { routes: [] },
      events: {
        schemaBase: "https://schemas.example.test/people",
        aggregates: ["organisation"],
        types: [],
        commands: [],
        audits: [],
        subscriptions: [],
        commandTargets: ["permissions"],
        acceptsCommandsFrom: [],
      },
      authz: az.declaration,
    }).declarations();
    expect(declarations.authz).toEqual({ model: "src/authz/model.fga", relations: PEOPLE_RELATIONS });
    expect(Value.Check(DeclarationsV1, declarations)).toBe(true);
  });
});
