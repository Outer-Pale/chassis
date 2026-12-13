import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ChangeResult, TxContext, TxExtension, TxResult, TxState } from "@outer-pale/chassis-db";
import { NotAResultOfThisTransactionError } from "@outer-pale/chassis-events";
import { startFakeOpenFga } from "@outer-pale/chassis-testing";
import type { FakeOpenFga } from "@outer-pale/chassis-testing";
import { GRANT_COMMAND, GRANT_DIRECT_FAILED, GRANT_WAIT_MS, PERMISSIONS_SCHEMAS_DIR, authz } from "../src/index.js";
import type { Authz, GrantBody, GrantTrxExtras } from "../src/index.js";
import { directGrant } from "../src/grant.js";
import { TOKEN, grantClients, memoryLogger, startGrantStubs } from "./grant-stubs.js";
import type { GrantStubs } from "./grant-stubs.js";
import { KEY, MODEL, STORE } from "./rig.js";

type AttachTrx = Parameters<TxExtension["attach"]>[0];

const SUB = "33333333-3333-4333-8333-333333333333";
const TENANT = "44444444-4444-4444-8444-444444444444";
const MODULE = `module sample
type sample_example
  relations
    define owner: [user]
    define can_read: [user]
`;
const RELATIONS = [
  { type: "sample_example", relation: "owner", sensitive: false },
  { type: "sample_example", relation: "can_read", sensitive: false },
];
const BODY: GrantBody = { object: "sample_example:e1", relation: "owner", user: `user:${SUB}`, version: 1, actor: { type: "app_user", id: SUB } };
const request = (extra: object = {}): TxContext => ({ caller: { sub: SUB, client_id: "web", tenant: TENANT }, id: "req-1", ...extra }) as TxContext;

let stubs: GrantStubs;
let fga: FakeOpenFga;

beforeAll(async () => {
  [stubs, fga] = await Promise.all([startGrantStubs(), startFakeOpenFga({ storeId: STORE, modelId: MODEL, presharedKey: KEY })]);
});
afterAll(async () => {
  await Promise.all([stubs?.stop(), fga?.stop()]);
});
beforeEach(() => {
  stubs.calls.length = 0;
  stubs.mode = "ok";
});

describe("directGrant", () => {
  let clients: ReturnType<typeof grantClients>;
  beforeEach(() => {
    clients = grantClients(stubs);
  });
  afterEach(async () => {
    await clients.outbound.close();
  });

  it("grant-direct: gets a service token with Basic, then posts /v1/grants with the token in x-chassis-internal-token and the body", async () => {
    const logger = memoryLogger();
    await directGrant({ ...clients, logger }, request(), BODY);
    expect(stubs.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /v1/service-tokens", "POST /v1/grants"]);
    const [token, grant] = stubs.calls;
    expect(token?.headers.authorization).toBe(`Basic ${Buffer.from("sample:s3cret").toString("base64")}`);
    expect(token?.body).toEqual({ audience: "permissions", tenant: TENANT });
    expect(grant?.headers["x-chassis-internal-token"]).toBe(TOKEN);
    expect(grant?.headers.authorization).toBeUndefined();
    // The person travels in the body (actor, and onBehalfOf for chassis-http on permissions), never in the token.
    expect(grant?.body).toEqual({ ...BODY, onBehalfOf: SUB });
    expect(logger.lines).toHaveLength(0);
  });

  it("grant-direct-failure-still-2xx: a 503 from permissions resolves and logs one line with the stable code", async () => {
    stubs.mode = "503";
    const logger = memoryLogger();
    await expect(directGrant({ ...clients, logger }, request(), BODY)).resolves.toBeUndefined();
    expect(logger.lines).toHaveLength(1);
    expect(logger.lines[0]?.fields).toMatchObject({ code: GRANT_DIRECT_FAILED, target: "permissions", reason: "status 503" });
    // Never the token.
    expect(JSON.stringify(logger.lines)).not.toContain(TOKEN);
  });

  it("grant-direct-failure-still-2xx: a refused connection resolves and logs one line", async () => {
    const refused = grantClients({ ...stubs, permissionsUrl: "http://127.0.0.1:1" });
    const logger = memoryLogger();
    await expect(directGrant({ ...refused, logger }, request(), BODY)).resolves.toBeUndefined();
    await refused.outbound.close();
    expect(logger.lines).toHaveLength(1);
    expect(logger.lines[0]?.fields).toMatchObject({ code: GRANT_DIRECT_FAILED, target: "permissions" });
  });

  it("grant-direct-waits-at-most-2s: a permissions that never answers delays by about 2 s", async () => {
    stubs.mode = "hang";
    const logger = memoryLogger();
    const started = Date.now();
    await directGrant({ ...clients, logger }, request(), BODY);
    const took = Date.now() - started;
    // The outbound client's own per-call timeout (the same budget) may end the call a little before the wait timer.
    expect(took).toBeGreaterThanOrEqual(GRANT_WAIT_MS - 250);
    expect(took).toBeLessThan(GRANT_WAIT_MS + 400);
    expect(logger.lines).toHaveLength(1);
    expect(logger.lines[0]?.fields).toMatchObject({ code: GRANT_DIRECT_FAILED });
  });

  it("grant-direct-budget-cap: with 300 ms left the wait is the budget minus 50 ms", async () => {
    stubs.mode = "hang";
    const logger = memoryLogger();
    const started = Date.now();
    await directGrant({ ...clients, logger }, request({ [Symbol.for("chassis.deadline")]: started + 300 }), BODY);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(180);
    expect(took).toBeLessThan(450);
    expect(logger.lines).toHaveLength(1);
  });

  it("grant-direct-budget-cap: with the budget spent no call is made", async () => {
    const logger = memoryLogger();
    await directGrant({ ...clients, logger }, request({ [Symbol.for("chassis.deadline")]: Date.now() + 20 }), BODY);
    expect(stubs.calls).toHaveLength(0);
    expect(logger.lines.map((l) => l.fields["reason"])).toEqual(["no budget"]);
  });
});

/** A transaction handle and state as db.tx hands them to an extension, without a database. */
function fakeTx(entries: [ChangeResult, TxResult][]) {
  const byResult = new Map<object, TxResult>(entries);
  const state: TxState = {
    results: entries.map(([, e]) => e),
    resultOf: (r) => byResult.get(r),
    markPublished: () => {},
    recordAdvance: () => {},
  };
  const commands: { target: string; type: string; key: string; payload: unknown }[] = [];
  const after: (() => Promise<void> | void)[] = [];
  const trx = {
    command: async (target: string, type: string, key: string, payload: unknown) => {
      commands.push({ target, type, key, payload });
    },
    afterCommit: (f: () => Promise<void> | void) => {
      after.push(f);
    },
  };
  return { trx, state, commands, after, commit: async () => { for (const f of after) await f(); } };
}

const created: ChangeResult = { version: 1, row: { id: "e1" } };
const createdEntry: TxResult = { aggregate: "example", table: "examples", id: "e1", version: 1, op: "create", published: true };

describe("trx.grant (no database)", () => {
  let az: Authz;
  let clients: ReturnType<typeof grantClients>;
  let logger: ReturnType<typeof memoryLogger>;
  beforeEach(() => {
    clients = grantClients(stubs, fga.url);
    logger = memoryLogger();
    az = authz({
      service: "sample",
      outbound: clients.outbound,
      settings: { url: fga.url, storeId: STORE, modelId: MODEL },
      key: KEY,
      relations: RELATIONS,
      model: "src/authz/model.fga",
      modelSource: MODULE,
      tokens: clients.tokens,
      logger,
    });
  });
  afterEach(async () => {
    await clients.outbound.close();
  });
  const attach = (tx: ReturnType<typeof fakeTx>, ctx: TxContext): GrantTrxExtras =>
    az.extension.attach(tx.trx as unknown as AttachTrx, ctx, tx.state) as unknown as GrantTrxExtras;

  it("eventsOptions names permissions as a command target with chassis-authz's schemas", () => {
    expect(az.eventsOptions.commandTargets).toEqual({ permissions: { schemasDir: PERMISSIONS_SCHEMAS_DIR } });
    expect(az.declaration.calls).toEqual(["permissions"]);
  });

  it("grant-actor-in-payload: the command payload and the direct body carry the request's caller", async () => {
    const tx = fakeTx([[created, createdEntry]]);
    const ctx = request();
    await attach(tx, ctx).grant(created, { relation: "owner" });
    expect(tx.commands).toEqual([{ target: "permissions", type: GRANT_COMMAND, key: "e1", payload: BODY }]);
    // The direct call runs only after commit.
    expect(stubs.calls).toHaveLength(0);
    await tx.commit();
    const grant = stubs.calls.find((c) => c.path === "/v1/grants");
    expect(grant?.body).toEqual({ ...BODY, onBehalfOf: SUB });
    // M18: with no incoming correlation id the request's own id names the operation, as on the grant command.
    expect(grant?.headers["x-chassis-correlation-id"]).toBe("req-1");
  });

  it("M18: the direct grant carries the request's correlation id", async () => {
    const tx = fakeTx([[created, createdEntry]]);
    await attach(tx, request({ correlationId: "op-share" })).grant(created, { relation: "owner" });
    await tx.commit();
    expect(stubs.calls.find((c) => c.path === "/v1/grants")?.headers["x-chassis-correlation-id"]).toBe("op-share");
  });

  it("M18: a correlation id the receiver would refuse is not sent, and the direct grant still goes", async () => {
    const tx = fakeTx([[created, createdEntry]]);
    await attach(tx, request({ correlationId: "urn:foreign/op" })).grant(created, { relation: "owner" });
    await tx.commit();
    const grant = stubs.calls.find((c) => c.path === "/v1/grants");
    expect(grant?.body).toEqual({ ...BODY, onBehalfOf: SUB });
    expect(grant?.headers["x-chassis-correlation-id"]).toBeUndefined();
  });

  it("grant-foreign-result-refused: a result from another transaction throws and writes no command", async () => {
    const tx = fakeTx([[created, createdEntry]]);
    const foreign: ChangeResult = { version: 1, row: { id: "e2" } };
    await expect(attach(tx, request()).grant(foreign, { relation: "owner" })).rejects.toBeInstanceOf(NotAResultOfThisTransactionError);
    expect(tx.commands).toHaveLength(0);
    expect(tx.after).toHaveLength(0);
  });

  it("an undeclared relation is refused", async () => {
    const tx = fakeTx([[created, createdEntry]]);
    await expect(attach(tx, request()).grant(created, { relation: "admin" })).rejects.toThrow(/not declared/);
    expect(tx.commands).toHaveLength(0);
  });

  it("grant-version-at-call: the payload carries the row's version when grant runs, after a second event moved it", async () => {
    const changed: ChangeResult = { version: 5, row: { id: "e1" } };
    const advanced: ChangeResult = { version: 6, row: { id: "e1" } };
    const tx = fakeTx([
      [changed, { ...createdEntry, version: 5, op: "change" }],
      [advanced, { ...createdEntry, version: 6, op: "change" }],
    ]);
    await attach(tx, request()).grant(changed, { relation: "owner" });
    expect((tx.commands[0]?.payload as GrantBody).version).toBe(6);
  });

  it("grant-then-check-higher: a check after trx.grant in the same request uses HIGHER_CONSISTENCY", async () => {
    const ctx = request();
    await az.can(ctx, "can_read", { type: "sample_example", id: "x1", tenant: TENANT });
    const tx = fakeTx([[created, createdEntry]]);
    await attach(tx, ctx).grant(created, { relation: "owner" });
    await az.can(ctx, "can_read", { type: "sample_example", id: "x1", tenant: TENANT });
    const checks = fga.requests().filter((r) => r.path.endsWith("/check"));
    expect(checks.map((r) => (r.body as { consistency: string }).consistency).slice(-2)).toEqual(["MINIMIZE_LATENCY", "HIGHER_CONSISTENCY"]);
  });

  it("trx.grant without authz({ tokens }) is refused before writing", async () => {
    const bare = authz({ service: "sample", outbound: clients.outbound, settings: { url: fga.url, storeId: STORE, modelId: MODEL }, key: KEY, relations: RELATIONS, model: "m.fga", modelSource: MODULE });
    const tx = fakeTx([[created, createdEntry]]);
    const g = bare.extension.attach(tx.trx as unknown as AttachTrx, request(), tx.state) as unknown as GrantTrxExtras;
    await expect(g.grant(created, { relation: "owner" })).rejects.toThrow(/tokens/);
    expect(tx.commands).toHaveLength(0);
  });
});
