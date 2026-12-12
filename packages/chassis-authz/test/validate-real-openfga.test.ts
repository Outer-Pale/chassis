import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOutbound } from "@outer-pale/chassis-core";
import type { Outbound } from "@outer-pale/chassis-core";
import { startTestOpenFga } from "@outer-pale/chassis-testing";
import type { TestOpenFga } from "@outer-pale/chassis-testing";
import { openFgaHttp } from "../src/openfga-http.js";
import { validateRelationship, writeRelationship } from "../src/write.js";
import type { WriteDeps } from "../src/write.js";

const MODEL = {
  schema_version: "1.1",
  type_definitions: [
    { type: "user" },
    {
      type: "doc",
      relations: { owner: { this: {} }, viewer: { this: {} } },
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
  const storeId = await fga.createStore("validate-real-jit");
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

const check = (t: { user: string; relation: string; object: string }): Promise<boolean> =>
  openFgaHttp({ outbound: deps.outbound, storeId: deps.settings.storeId, modelId: deps.settings.modelId, key: deps.key }).check(
    t,
    "HIGHER_CONSISTENCY",
    5_000,
  );

describe("validateRelationship against a real OpenFGA (jit)", () => {
  it.each([
    ["a direct relation", { object: "doc:v1", relation: "owner", user: "user:a" }],
    ["a wildcard the relation takes", { object: "doc:v2", relation: "viewer", user: "user:*" }],
  ])("validate-stores-nothing-%s: after validate the tuple is still not held; after a grant it is", async (_name, tuple) => {
    await validateRelationship(deps, tuple);
    const probe = tuple.user === "user:*" ? { ...tuple, user: "user:someone" } : tuple;
    expect(await check(probe)).toBe(false);
    await writeRelationship(deps, { op: "grant", tuple });
    expect(await check(probe)).toBe(true);
  });
});
