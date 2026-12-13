import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOutbound } from "@outer-pale/chassis-core";
import type { Outbound } from "@outer-pale/chassis-core";
import { startTestOpenFga } from "@outer-pale/chassis-testing";
import type { TestOpenFga } from "@outer-pale/chassis-testing";
import { readRelationship, validateRelationship, writeRelationship } from "../src/write.js";
import type { WriteDeps } from "../src/write.js";
import { problemOf } from "./rig.js";

// The model the review's repro used (M14): a direct relation, a computed one, and a relation that takes a wildcard.
const MODEL = {
  schema_version: "1.1",
  type_definitions: [
    { type: "user" },
    { type: "tenant", relations: { member: { this: {} } }, metadata: { relations: { member: { directly_related_user_types: [{ type: "user" }] } } } },
    {
      type: "doc",
      relations: {
        owner: { this: {} },
        viewer: { this: {} },
        can_read: { union: { child: [{ computedUserset: { relation: "owner" } }, { computedUserset: { relation: "viewer" } }] } },
      },
      metadata: {
        relations: {
          owner: { directly_related_user_types: [{ type: "user" }] },
          viewer: { directly_related_user_types: [{ type: "user" }, { type: "user", wildcard: {} }] },
        },
      },
    },
  ],
};

const target = { breaker: { threshold: 0.5, windowMs: 10_000, minimumRps: 2, halfOpenAfterMs: 5_000 }, bulkhead: 32, retries: 0 };
let fga: TestOpenFga;
let outbound: Outbound;
let deps: WriteDeps;

beforeAll(async () => {
  fga = await startTestOpenFga();
  const storeId = await fga.createStore("write-real");
  const modelId = await fga.writeModel(storeId, MODEL);
  outbound = createOutbound({
    targets: { openfga: { url: fga.url } },
    settings: { default: target, openfga: target, permissions: target, edgeAuth: target },
    report: () => {},
  });
  deps = { outbound, settings: { url: fga.url, storeId, modelId }, key: fga.presharedKey };
}, 180_000);

afterAll(async () => {
  await outbound?.close();
  await fga?.stop();
});

const refused = { status: 422, retryable: false, code: "relationship-invalid" };

describe("relationship writes against a real OpenFGA", () => {
  it.each([
    ["a computed relation", { object: "doc:1", relation: "can_read", user: "user:a" }],
    ["a wildcard the relation does not take", { object: "doc:1", relation: "owner", user: "user:*" }],
    ["a subject type the relation does not take", { object: "doc:1", relation: "owner", user: "tenant:x" }],
    ["a userset the relation does not take", { object: "doc:1", relation: "owner", user: "tenant:x#member" }],
  ])("invalid-%s: validate and write both answer 422 relationship-invalid", async (_name, tuple) => {
    expect(await problemOf(validateRelationship(deps, tuple))).toEqual(refused);
    expect(await problemOf(writeRelationship(deps, { op: "grant", tuple }))).toEqual(refused);
  });

  it.each([
    ["an unknown relation", { object: "doc:1", relation: "nonexistent", user: "user:a" }],
    ["an unknown type", { object: "nodoc:1", relation: "owner", user: "user:a" }],
  ])("not-in-model-%s: stays 503 retryable, since a newer model may add it", async (_name, tuple) => {
    const unavailable = { status: 503, retryable: true, code: "authz-unavailable" };
    expect(await problemOf(validateRelationship(deps, tuple))).toEqual(unavailable);
    expect(await problemOf(writeRelationship(deps, { op: "grant", tuple }))).toEqual(unavailable);
  });

  it.each([
    ["a direct relation", { object: "doc:2", relation: "owner", user: "user:a" }],
    ["a wildcard the relation takes", { object: "doc:2", relation: "viewer", user: "user:*" }],
  ])("valid-%s: validate passes and writes nothing; the write then succeeds", async (_name, tuple) => {
    await validateRelationship(deps, tuple);
    await writeRelationship(deps, { op: "revoke", tuple }); // on_missing ignore: proves validate wrote nothing to collide with
    await writeRelationship(deps, { op: "grant", tuple });
  });

  it("wrong-model: a 400 for a model id that does not exist stays 503 retryable", async () => {
    const wrong = { ...deps, settings: { ...deps.settings, modelId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" } };
    const tuple = { object: "doc:3", relation: "owner", user: "user:a" };
    expect(await problemOf(validateRelationship(wrong, tuple))).toEqual({ status: 503, retryable: true, code: "authz-unavailable" });
    expect(await problemOf(writeRelationship(wrong, { op: "grant", tuple }))).toEqual({ status: 503, retryable: true, code: "authz-unavailable" });
  });
});

describe("readRelationship against a real OpenFGA (skeleton review M13, M15)", () => {
  it("stored-tuple: true after a grant, false after its revoke", async () => {
    const tuple = { object: "doc:r1", relation: "owner", user: "user:a" };
    await writeRelationship(deps, { op: "grant", tuple });
    expect(await readRelationship(deps, tuple)).toBe(true);
    await writeRelationship(deps, { op: "revoke", tuple });
    expect(await readRelationship(deps, tuple)).toBe(false);
  });

  it("derived-is-not-stored: a relation that holds only through the model reads false", async () => {
    await writeRelationship(deps, { op: "grant", tuple: { object: "doc:r2", relation: "owner", user: "user:b" } });
    expect(await readRelationship(deps, { object: "doc:r2", relation: "can_read", user: "user:b" })).toBe(false);
  });

  it("exact-match: another subject on the same object and relation does not count", async () => {
    await writeRelationship(deps, { op: "grant", tuple: { object: "doc:r3", relation: "viewer", user: "user:*" } });
    expect(await readRelationship(deps, { object: "doc:r3", relation: "viewer", user: "user:c" })).toBe(false);
    expect(await readRelationship(deps, { object: "doc:r3", relation: "viewer", user: "user:*" })).toBe(true);
  });

  it("missing-store: an empty answer from a store that does not exist is 503, not false", async () => {
    const wrong = { ...deps, settings: { ...deps.settings, storeId: "01HXXXXXXXXXXXXXXXXXXXXXXX" } };
    expect(await problemOf(readRelationship(wrong, { object: "doc:r1", relation: "owner", user: "user:a" }))).toEqual({
      status: 503,
      retryable: true,
      code: "authz-unavailable",
    });
  });

  it("unavailable: OpenFGA unreachable answers 503 retryable", async () => {
    const dead = createOutbound({
      targets: { openfga: { url: "http://127.0.0.1:9" } },
      settings: { default: target, openfga: target, permissions: target, edgeAuth: target },
      report: () => {},
    });
    try {
      expect(await problemOf(readRelationship({ ...deps, outbound: dead }, { object: "doc:r1", relation: "owner", user: "user:a" }))).toEqual({
        status: 503,
        retryable: true,
        code: "authz-unavailable",
      });
    } finally {
      await dead.close();
    }
  });
});
