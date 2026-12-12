import { describe, expect, it } from "vitest";
import { defineAggregate } from "@outer-pale/chassis-db";
import { ProblemException } from "@outer-pale/chassis-http";
import type { ObjectRef } from "../src/check.js";
import type { VersionReader } from "../src/revoke.js";
import { createRequireStored } from "../src/stored.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";
const examples = defineAggregate({ type: "example", table: "examples" });

function rig(stored: number | undefined, allow: boolean) {
  const events: string[] = [];
  const reads: { tenant: string; id: string; remainingMs: number }[] = [];
  const reader: VersionReader = async (tenant, _aggregate, id, remainingMs) => {
    events.push("read");
    reads.push({ tenant, id, remainingMs });
    return stored;
  };
  const checked: ObjectRef[] = [];
  const requireStored = createRequireStored({
    service: "sample-svc",
    declared: new Set(["sample_svc_example#can_change"]),
    versions: () => reader,
    require: async (_ctx, _relation, object) => {
      events.push("check");
      checked.push(object);
      if (!allow) throw new ProblemException({ type: "about:blank", title: "Forbidden", status: 403, code: "forbidden" } as never);
    },
    now: () => 1000,
  });
  return { requireStored, events, reads, checked };
}

const request = (caller?: object, extra: Record<string | symbol, unknown> = { budgetMs: 2000 }) => ({ headers: {}, caller, ...extra });

describe("authz.requireStored", () => {
  it("require-stored-reads-then-checks: reads the row for the caller's tenant, then checks it as that tenant's object", async () => {
    const r = rig(4, true);
    await r.requireStored(request({ sub: "u", tenant: TENANT }), "can_change", { aggregate: examples, id: ID });
    expect(r.events).toEqual(["read", "check"]);
    expect(r.reads[0]).toMatchObject({ tenant: TENANT, id: ID });
    expect(r.reads[0]?.remainingMs).toBe(1950);
    expect(r.checked).toEqual([{ type: "sample_svc_example", id: ID, tenant: TENANT }]);
  });

  it("require-stored-missing-404: no row is a 404 with no check, so an invented id writes no refusal audit", async () => {
    const r = rig(undefined, true);
    const error = await r.requireStored(request({ sub: "u", tenant: TENANT }), "can_change", { aggregate: examples, id: ID }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProblemException);
    expect((error as ProblemException).problem).toMatchObject({ status: 404, code: "not-found" });
    expect(r.events).toEqual(["read"]);
  });

  it("require-stored-refused: a refusal from require passes through", async () => {
    const r = rig(1, false);
    const error = await r.requireStored(request({ sub: "u", tenant: TENANT }), "can_change", { aggregate: examples, id: ID }).catch((e: unknown) => e);
    expect((error as ProblemException).problem).toMatchObject({ status: 403 });
  });

  it("require-stored-no-caller: no verified caller skips the read and lets require refuse", async () => {
    const r = rig(1, false);
    await expect(r.requireStored(request(), "can_change", { aggregate: examples, id: ID })).rejects.toBeInstanceOf(ProblemException);
    expect(r.events).toEqual(["check"]);
    expect(r.checked[0]?.tenant).toBe("");
  });

  it("require-stored-undeclared: an undeclared relation throws before any read", async () => {
    const r = rig(undefined, true);
    await expect(r.requireStored(request({ sub: "u", tenant: TENANT }), "can_shred", { aggregate: examples, id: ID })).rejects.toThrow(/not declared/);
    expect(r.events).toEqual([]);
  });

  it("require-stored-deadline: the request deadline bounds the read, and a spent one is a 504 with no read", async () => {
    const r = rig(1, true);
    await r.requireStored(request({ sub: "u", tenant: TENANT }, { [Symbol.for("chassis.deadline")]: 1800 }), "can_change", { aggregate: examples, id: ID });
    expect(r.reads[0]?.remainingMs).toBe(750);
    const spent = await r
      .requireStored(request({ sub: "u", tenant: TENANT }, { [Symbol.for("chassis.deadline")]: 1020 }), "can_change", { aggregate: examples, id: ID })
      .catch((e: unknown) => e);
    expect((spent as ProblemException).problem).toMatchObject({ status: 504, code: "deadline-exceeded" });
    expect(r.reads).toHaveLength(1);
  });
});
