import { describe, expect, it } from "vitest";
import { createRefusalWindow } from "../src/refusal.js";

function setup() {
  let now = 1_000_000;
  const counted: { value: number; attributes: Record<string, string> }[] = [];
  const window = createRefusalWindow({
    service: "sample",
    now: () => now,
    counter: { add: (value, attributes) => void counted.push({ value, attributes }) },
  });
  return { window, counted, advance: (ms: number) => void (now += ms) };
}

describe("refusal window", () => {
  it("window-first-writes: the first refusal of a triple asks to write", () => {
    const s = setup();
    expect(s.window.take("user:P", "can_read", "sample_example:1")).toBe(true);
    expect(s.counted).toHaveLength(0);
  });

  it("window-second-counts: a second refusal 30 s later does not write and adds 1 to chassis.authz.refusals", () => {
    const s = setup();
    s.window.take("user:P", "can_read", "sample_example:1");
    s.advance(30_000);
    expect(s.window.take("user:P", "can_read", "sample_example:1")).toBe(false);
    expect(s.counted).toEqual([{ value: 1, attributes: { action: "can_read", service: "sample" } }]);
  });

  it("window-other-object-writes: a refusal on another object writes", () => {
    const s = setup();
    s.window.take("user:P", "can_read", "sample_example:1");
    s.advance(1_000);
    expect(s.window.take("user:P", "can_read", "sample_example:2")).toBe(true);
    expect(s.window.take("user:Q", "can_read", "sample_example:1")).toBe(true);
    expect(s.window.take("user:P", "can_change", "sample_example:1")).toBe(true);
    expect(s.counted).toHaveLength(0);
  });

  it("window-expires: 61 s after the first, a refusal writes again", () => {
    const s = setup();
    s.window.take("user:P", "can_read", "sample_example:1");
    s.advance(61_000);
    expect(s.window.take("user:P", "can_read", "sample_example:1")).toBe(true);
    s.advance(30_000);
    expect(s.window.take("user:P", "can_read", "sample_example:1")).toBe(false);
  });

  it("window-pruned: entries older than a minute are removed on the next write", () => {
    const s = setup();
    for (let i = 0; i < 100; i += 1) s.window.take("user:P", "can_read", `sample_example:${i}`);
    expect(s.window.size()).toBe(100);
    s.advance(60_000);
    expect(s.window.take("user:P", "can_read", "sample_example:new")).toBe(true);
    expect(s.window.size()).toBe(1);
  });

  it("window-forget: a failed write reopens the triple", () => {
    const s = setup();
    s.window.take("user:P", "can_read", "sample_example:1");
    s.window.forget("user:P", "can_read", "sample_example:1");
    expect(s.window.take("user:P", "can_read", "sample_example:1")).toBe(true);
  });
});
