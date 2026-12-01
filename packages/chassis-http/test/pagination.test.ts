import { describe, expect, it } from "vitest";
import { ProblemException, decodePageToken, encodePageToken } from "@outer-pale/chassis-http";

const KEY = "k".repeat(32);

describe("signed pageToken (REQ-4.10)", () => {
  it("round-trips, including non-ASCII cursors", () => {
    for (const cursor of ["abc", "", '{"after":"é/日本"}']) {
      expect(decodePageToken(encodePageToken(cursor, KEY), KEY)).toBe(cursor);
    }
  });

  it("a token with one changed character is refused with a 400 Problem", () => {
    const token = encodePageToken("cursor-1", KEY);
    for (let i = 0; i < token.length; i++) {
      if (token[i] === ".") continue;
      const flipped = token.slice(0, i) + (token[i] === "A" ? "B" : "A") + token.slice(i + 1);
      expect(() => decodePageToken(flipped, KEY)).toThrow(ProblemException);
    }
    try {
      decodePageToken(token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"), KEY);
      expect.unreachable();
    } catch (e) {
      expect((e as ProblemException).problem).toMatchObject({ status: 400, code: "invalid-page-token", retryable: false });
    }
  });

  it("a token signed with another key, or not shaped like a token, is refused", () => {
    expect(() => decodePageToken(encodePageToken("c", "other-key"), KEY)).toThrow(ProblemException);
    for (const junk of ["", "x", "a.b.c", "."]) expect(() => decodePageToken(junk, KEY)).toThrow(ProblemException);
  });
});
