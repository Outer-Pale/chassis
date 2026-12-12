import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FINAL_REFUSAL } from "@outer-pale/chassis-events";
import { ProblemException } from "@outer-pale/chassis-http";
import { validateRelationship, writeRelationship } from "../src/write.js";
import { KEY, MODEL, STORE, obj, problemOf, request, rig } from "./rig.js";
import type { Rig } from "./rig.js";

const tuple = { user: "user:P", relation: "can_read", object: "sample_example:1" };
const settings = { url: "unused", storeId: STORE, modelId: MODEL };

let r: Rig;
const deps = () => ({ outbound: r.outbound, settings, key: KEY });
const writes = () => r.fake.requests().filter((q) => q.path === `/stores/${STORE}/write`);

beforeEach(async () => {
  r = await rig();
});

afterEach(async () => {
  await r.stop();
});

describe("@outer-pale/chassis-authz/write", () => {
  it("write-grant-ignore-duplicate: the same grant twice gives no error and one tuple", async () => {
    await writeRelationship(deps(), { op: "grant", tuple });
    await writeRelationship(deps(), { op: "grant", tuple });
    expect(writes()).toHaveLength(2);
    for (const w of writes()) {
      expect(w.body).toEqual({ writes: { tuple_keys: [tuple], on_duplicate: "ignore" }, authorization_model_id: MODEL });
      expect(w.headers.authorization).toBe(`Bearer ${KEY}`);
    }
    expect(await r.authz.can(request("P"), "can_read", obj("1"))).toBe(true);
    // One tuple: a single revoke removes it.
    await writeRelationship(deps(), { op: "revoke", tuple });
    expect(await r.authz.can(request("P", "t1", { id: "second" }), "can_read", obj("1"))).toBe(false);
  });

  it("write-revoke-ignore-missing: revoking a tuple that is not there gives no error", async () => {
    await writeRelationship(deps(), { op: "revoke", tuple });
    expect(writes()).toHaveLength(1);
    expect(writes()[0]?.body).toEqual({ deletes: { tuple_keys: [tuple], on_missing: "ignore" }, authorization_model_id: MODEL });
  });

  it("write-failure-throws: OpenFGA answering 503 throws a 503 retryable Problem, not swallowed", async () => {
    r.fake.failNext(1, "503");
    expect(await problemOf(writeRelationship(deps(), { op: "grant", tuple }))).toEqual({ status: 503, retryable: true, code: "authz-unavailable" });
    expect(await r.authz.can(request("P"), "can_read", obj("1"))).toBe(false);
  });

  it("write-invalid-final: OpenFGA's 400 for a tuple the model cannot hold is 422 relationship-invalid, final", async () => {
    r.fake.failNext(1, "invalid");
    const error = await writeRelationship(deps(), { op: "grant", tuple }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProblemException);
    expect((error as ProblemException).problem).toMatchObject({ status: 422, retryable: false, code: "relationship-invalid" });
    expect((error as Record<symbol, unknown>)[FINAL_REFUSAL]).toBe(true);
  });

  it("write-other-refusal-unavailable: a non-200 that is not a tuple refusal stays 503 retryable", async () => {
    const wrong = { outbound: r.outbound, settings, key: "wrong-key" };
    // The fake answers 401 to a wrong key; any non-200 other than a tuple refusal is 503.
    expect(await problemOf(writeRelationship(wrong, { op: "grant", tuple }))).toEqual({ status: 503, retryable: true, code: "authz-unavailable" });
  });

  it("validate-writes-nothing: validateRelationship checks with the tuple as a contextual tuple and writes nothing", async () => {
    await validateRelationship(deps(), tuple);
    expect(writes()).toHaveLength(0);
    const calls = r.fake.requests();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe(`/stores/${STORE}/check`);
    expect(calls[0]?.body).toEqual({ tuple_key: tuple, contextual_tuples: { tuple_keys: [tuple] }, authorization_model_id: MODEL });
  });

  it("validate-invalid-and-unavailable: a refused tuple is 422 final; OpenFGA down is 503 retryable", async () => {
    r.fake.failNext(1, "invalid");
    expect(await problemOf(validateRelationship(deps(), tuple))).toEqual({ status: 422, retryable: false, code: "relationship-invalid" });
    r.fake.failNext(1, "503");
    expect(await problemOf(validateRelationship(deps(), tuple))).toEqual({ status: 503, retryable: true, code: "authz-unavailable" });
  });
});
