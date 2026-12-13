import { describe, expect, it } from "vitest";
import { handleRecord, type LoopDeps, type RawRecord } from "../src/consumer/loop.js";

// M37 (S10): the offset commit is awaited, so a slow or failing commit holds the loop instead of being left floating.
const deps = { subscriber: "s", handlers: new Map(), logger: { info() {}, warn() {}, error() {} }, sleep: async () => false, retryDelayMs: 1, isStopping: () => false } as unknown as LoopDeps;
// A record with no ce_* headers is dropped without touching the database, then its offset is committed.
const record = (commit: () => Promise<void>): RawRecord => ({ topic: "ev.a.b", partition: 0, offset: 0n, headers: new Map(), commit });

describe("offset commit (D-24)", () => {
  it("handleRecord resolves only after the offset commit has resolved", async () => {
    let done = false;
    await handleRecord(deps, record(() => new Promise((r) => setTimeout(() => ((done = true), r()), 50))));
    expect(done).toBe(true);
  });

  it("a failed offset commit fails handleRecord", async () => {
    await expect(handleRecord(deps, record(() => Promise.reject(new Error("commit lost"))))).rejects.toThrow("commit lost");
  });
});
