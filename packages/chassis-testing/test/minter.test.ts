import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_ISSUER, mintInternalToken, startTestJwks, type TestJwks } from "@outer-pale/chassis-testing";

let jwks: TestJwks;
beforeAll(async () => {
  jwks = await startTestJwks();
});
afterAll(async () => {
  await jwks.close();
});

describe("test JWKS and minter (REQ-4.11)", () => {
  it("a minted token verifies against the test JWKS with typ at+jwt and the kid", async () => {
    const token = await mintInternalToken({ aud: "svc" }, { jwks });
    expect(decodeProtectedHeader(token)).toMatchObject({ alg: "EdDSA", typ: "at+jwt", kid: jwks.kid });
    const { payload } = await jwtVerify(token, createRemoteJWKSet(new URL(jwks.url)), {
      issuer: TEST_ISSUER,
      audience: "svc",
      typ: "at+jwt",
    });
    expect(payload["client_id"]).toBe("test-client");
    expect(jwks.requests).toContain("/.well-known/jwks.json");
  });

  it("the bad-token options change exactly what they name", async () => {
    expect(decodeProtectedHeader(await mintInternalToken({}, { jwks, typ: "JWT" })).typ).toBe("JWT");
    expect(decodeProtectedHeader(await mintInternalToken({}, { jwks, alg: "HS256" })).alg).toBe("HS256");
    const body = (t: string) => JSON.parse(Buffer.from(t.split(".")[1] ?? "", "base64url").toString()) as Record<string, unknown>;
    expect(body(await mintInternalToken({}, { jwks, omit: ["jti"] }))).not.toHaveProperty("jti");
    expect(body(await mintInternalToken({}, { jwks, aud: "other" }))["aud"]).toBe("other");
    const expired = body(await mintInternalToken({}, { jwks, expiresIn: -120 }));
    expect(Number(expired["exp"])).toBeLessThan(Date.now() / 1000);
  });
});
