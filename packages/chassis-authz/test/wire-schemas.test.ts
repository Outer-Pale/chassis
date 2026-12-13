import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Compile } from "typebox/compile";
import { describe, expect, it } from "vitest";
import { PERMISSIONS_SCHEMAS_DIR } from "../src/index.js";

// L20 (review 04-17): the direct-call bodies are closed; a field neither side knows is refused.

const schema = (name: string) => Compile(JSON.parse(readFileSync(join(PERMISSIONS_SCHEMAS_DIR, "bodies", name), "utf8")));
const SUB = "33333333-3333-4333-8333-333333333333";
const grant = { object: "sample_example:e1", relation: "owner", user: `user:${SUB}`, version: 1, actor: { type: "app_user", id: SUB } };
const revoke = { ...grant, relation: "can_read", version: 2, key: "a".repeat(64) };

describe("wire schemas (D-16)", () => {
  it("the grant body accepts what directGrant sends, less onBehalfOf, and refuses any other field", () => {
    const v = schema("grants.v1.json");
    expect(v.Check(grant)).toBe(true);
    expect(v.Check({ ...grant, extra: true })).toBe(false);
  });

  it("the revoke body is closed too", () => {
    const v = schema("revokes.v1.json");
    expect(v.Check(revoke)).toBe(true);
    expect(v.Check({ ...revoke, extra: true })).toBe(false);
  });
});
