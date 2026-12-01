import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeRelationship } from "../src/write.js";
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
});
