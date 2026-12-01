import { afterEach, describe, expect, it } from "vitest";
import { obj, problemOf, request, rig } from "./rig.js";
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

const ids = (n: number): string[] => Array.from({ length: n }, (_v, i) => `id-${i}`);
const batches = (r: Rig): number => r.fake.requests().filter((c) => c.path.endsWith("/batch-check")).length;

describe("lists", () => {
  it("allowed-one-batch: 30 objects make one batch-check call and a Map by object id", async () => {
    const r = await make({ tuples: ids(30).filter((_x, i) => i % 3 === 0).map((id) => ["user:P", "can_read", `sample_example:${id}`] as const) });
    const out = await r.authz.allowed(request(), "can_read", ids(30).map((id) => obj(id)));
    expect(batches(r)).toBe(1);
    expect(out.size).toBe(30);
    expect(out.get("id-0")).toBe(true);
    expect(out.get("id-1")).toBe(false);
    expect([...out.values()].filter(Boolean)).toHaveLength(10);
  });

  it("allowed-chunks-of-50: 120 objects make three calls", async () => {
    const r = await make({ tuples: [["user:P", "can_read", "sample_example:id-119"]] });
    const out = await r.authz.allowed(request(), "can_read", ids(120).map((id) => obj(id)));
    expect(batches(r)).toBe(3);
    expect(out.size).toBe(120);
    expect(out.get("id-119")).toBe(true);
    expect(out.get("id-60")).toBe(false);
  });

  it("allowed-cross-tenant-filtered: another tenant's objects are false and not sent", async () => {
    const r = await make({ tuples: [["user:P", "can_read", "sample_example:mine"], ["user:P", "can_read", "sample_example:theirs"]] });
    const out = await r.authz.allowed(request(), "can_read", [obj("mine"), obj("theirs", "t2")]);
    expect(out.get("mine")).toBe(true);
    expect(out.get("theirs")).toBe(false);
    const sent = (r.fake.requests()[0]?.body as { checks: { tuple_key: { object: string } }[] }).checks;
    expect(sent.map((c) => c.tuple_key.object)).toEqual(["sample_example:mine"]);
  });

  it("which-one-call: one list-objects call returns the ids of the type", async () => {
    const r = await make({ tuples: [["user:P", "can_read", "sample_example:a"], ["user:P", "can_read", "sample_example:b"], ["user:Q", "can_read", "sample_example:c"]] });
    expect((await r.authz.which(request(), "can_read", "sample_example")).sort()).toEqual(["a", "b"]);
    expect(r.fake.requests()).toHaveLength(1);
    expect(r.fake.requests()[0]?.path).toMatch(/\/list-objects$/);
  });

  it("lists-fail-closed: a 503 makes allowed and which throw 503 retryable", async () => {
    const r = await make();
    r.fake.failNext(1, "503");
    expect(await problemOf(r.authz.allowed(request(), "can_read", [obj("1")]))).toMatchObject({ status: 503, retryable: true });
    r.fake.failNext(1, "503");
    expect(await problemOf(r.authz.which(request(), "can_read", "sample_example"))).toMatchObject({ status: 503, retryable: true });
  });
});
