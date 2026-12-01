import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Outbound, ServiceTokens } from "@outer-pale/chassis-core";
import { defineAggregate } from "@outer-pale/chassis-db";
import type { TxState } from "@outer-pale/chassis-db";
import { ProblemException } from "@outer-pale/chassis-http";
import { PENDING_REVOKES, RevokeUntouchedError, checkRevokesTouched, createRevoke, revokeKey } from "../src/revoke.js";
import type { Revoke, VersionReader } from "../src/revoke.js";
import { grantClients, startGrantStubs } from "./grant-stubs.js";
import type { GrantStubs } from "./grant-stubs.js";

const SUB = "33333333-3333-4333-8333-333333333333";
const TENANT = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";
const IDEM = "revoke-key-0000000001";
const examples = defineAggregate({ type: "example", table: "examples" });

let stubs: GrantStubs;
let outbound: Outbound;
let tokens: ServiceTokens;
let reads: number;
let stored: number | undefined;
let revoke: Revoke;

const reader: VersionReader = async () => {
  reads += 1;
  return stored;
};

const request = (headers: Record<string, string>) => ({ headers, caller: { sub: SUB, client_id: "web", tenant: TENANT }, id: "req-1", budgetMs: 2000 });

async function problemOf(p: Promise<unknown>): Promise<{ status: number; code: string; retryable: boolean }> {
  const error = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ProblemException);
  return (error as ProblemException).problem as { status: number; code: string; retryable: boolean };
}

const revokeCalls = () => stubs.calls.filter((c) => c.path === "/v1/revokes");

beforeAll(async () => {
  stubs = await startGrantStubs();
  ({ outbound, tokens } = grantClients(stubs));
  revoke = createRevoke({
    service: "sample",
    declared: new Set(["sample_example#can_read"]),
    outbound,
    tokens,
    versions: () => reader,
    markWrite: () => undefined,
  });
});

afterAll(async () => {
  await outbound?.close();
  await stubs?.stop();
});

beforeEach(() => {
  stubs.calls.length = 0;
  stubs.revokeMode = "ok";
  reads = 0;
  stored = 3;
});

describe("authz.revoke before any call", () => {
  it("revoke-no-if-match-428: no If-Match is 428 precondition-required, with no call", async () => {
    const p = await problemOf(revoke(request({ "idempotency-key": IDEM }), { aggregate: examples, id: ID }, { relation: "can_read", user: `user:${SUB}` }));
    expect(p).toMatchObject({ status: 428, code: "precondition-required" });
    expect(stubs.calls).toHaveLength(0);
  });

  it("revoke-forged-if-match-412: If-Match of another version is 412 precondition-failed, with no call", async () => {
    const req = request({ "idempotency-key": IDEM, "if-match": '"7"' });
    const p = await problemOf(revoke(req, { aggregate: examples, id: ID }, { relation: "can_read", user: `user:${SUB}` }));
    expect(p).toMatchObject({ status: 412, code: "precondition-failed" });
    expect(reads).toBe(1);
    expect(stubs.calls).toHaveLength(0);
    expect((req as Record<symbol, unknown>)[PENDING_REVOKES]).toBeUndefined();
  });

  it("revoke-no-idempotency-key: no Idempotency-Key is refused (400 idempotency-key-required) before any read or call", async () => {
    const p = await problemOf(revoke(request({ "if-match": '"3"' }), { aggregate: examples, id: ID }, { relation: "can_read", user: `user:${SUB}` }));
    expect(p).toMatchObject({ status: 400, code: "idempotency-key-required" });
    expect(reads).toBe(0);
    expect(stubs.calls).toHaveLength(0);
  });

  it("revoke-bad-idempotency-key: a malformed Idempotency-Key is 400 bad-request before any read or call", async () => {
    const p = await problemOf(revoke(request({ "idempotency-key": "short", "if-match": '"3"' }), { aggregate: examples, id: ID }, { relation: "can_read", user: `user:${SUB}` }));
    expect(p).toMatchObject({ status: 400, code: "bad-request" });
    expect(reads).toBe(0);
    expect(stubs.calls).toHaveLength(0);
  });

  it("revoke-missing-row-404: no stored row is 404 with no call", async () => {
    stored = undefined;
    const p = await problemOf(revoke(request({ "idempotency-key": IDEM, "if-match": '"3"' }), { aggregate: examples, id: ID }, { relation: "can_read", user: `user:${SUB}` }));
    expect(p).toMatchObject({ status: 404, code: "not-found" });
    expect(stubs.calls).toHaveLength(0);
  });

  it("revoke-undeclared-relation: a relation not in authz({ relations }) throws before any read", async () => {
    await expect(revoke(request({ "idempotency-key": IDEM, "if-match": '"3"' }), { aggregate: examples, id: ID }, { relation: "owner", user: `user:${SUB}` })).rejects.toThrow(/not declared/);
    expect(reads).toBe(0);
  });
});

describe("authz.revoke sends", () => {
  it("revoke-key: sha256 hex of the canonical JSON of key, object, relation and subject", () => {
    const k = revokeKey(IDEM, `sample_example:${ID}`, "can_read", `user:${SUB}`);
    const canonical = `{"key":"${IDEM}","object":"sample_example:${ID}","relation":"can_read","subject":"user:${SUB}"}`;
    expect(k).toBe(createHash("sha256").update(canonical).digest("hex"));
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(revokeKey(IDEM, `sample_example:${ID}`, "can_read", "user:other")).not.toBe(k);
  });

  it("revoke-sends-n-plus-1: the stored version plus one and the derived key, with a service token", async () => {
    const req = request({ "idempotency-key": IDEM, "if-match": '"3"' });
    await revoke(req, { aggregate: examples, id: ID }, { relation: "can_read", user: `user:${SUB}` });
    const calls = revokeCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers["x-chassis-internal-token"]).toBe("stub-service-token");
    expect(calls[0]?.headers.authorization).toBeUndefined();
    expect(calls[0]?.body).toEqual({
      object: `sample_example:${ID}`,
      relation: "can_read",
      user: `user:${SUB}`,
      version: 4,
      key: revokeKey(IDEM, `sample_example:${ID}`, "can_read", `user:${SUB}`),
      actor: { type: "app_user", id: SUB },
      onBehalfOf: SUB,
    });
    expect((req as Record<symbol, unknown>)[PENDING_REVOKES]).toEqual([{ aggregate: "example", id: ID }]);
  });

  it("revoke-503-and-403-local: 503 becomes 503 authz-unavailable retryable; 403 stays 403 with permissions' code", async () => {
    stubs.revokeMode = "503";
    const failed = await problemOf(revoke(request({ "idempotency-key": IDEM, "if-match": '"3"' }), { aggregate: examples, id: ID }, { relation: "can_read", user: `user:${SUB}` }));
    expect(failed).toMatchObject({ status: 503, code: "authz-unavailable", retryable: true });
    stubs.revokeMode = "403";
    const refused = await problemOf(revoke(request({ "idempotency-key": IDEM, "if-match": '"3"' }), { aggregate: examples, id: ID }, { relation: "can_read", user: `user:${SUB}` }));
    expect(refused).toMatchObject({ status: 403, code: "forbidden", retryable: false });
  });
});

describe("the commit-time check", () => {
  const state = (results: { aggregate: string; id: string; op: "create" | "change" | "delete" }[]): TxState =>
    ({ results: results.map((r) => ({ ...r, table: "examples", version: 2, published: true })) }) as unknown as TxState;

  it("revoke-touched-check: passes when the aggregate was changed or deleted, fails otherwise", () => {
    const ctx = { [PENDING_REVOKES]: [{ aggregate: "example", id: ID }] };
    expect(() => checkRevokesTouched(ctx, state([{ aggregate: "example", id: ID, op: "change" }]))).not.toThrow();
    expect(() => checkRevokesTouched(ctx, state([{ aggregate: "example", id: ID, op: "delete" }]))).not.toThrow();
    expect(() => checkRevokesTouched(ctx, state([{ aggregate: "example", id: "other", op: "change" }]))).toThrow(RevokeUntouchedError);
    expect(() => checkRevokesTouched(ctx, state([]))).toThrow(RevokeUntouchedError);
    expect(() => checkRevokesTouched({}, state([]))).not.toThrow();
  });
});
