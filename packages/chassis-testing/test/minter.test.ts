import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NONE_INTERNAL_SKIP_REASON, TEST_ISSUER, mintAccessToken, mintInternalToken, startTestJwks, type TestJwks } from "@outer-pale/chassis-testing";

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

describe("Keycloak-like access tokens (A17, REQ-5.7, REQ-5.8)", () => {
  const body = (t: string) => JSON.parse(Buffer.from(t.split(".")[1] ?? "", "base64url").toString()) as Record<string, unknown>;
  const org = { organization: { dev: { tenant_id: ["33333333-3333-4333-8333-333333333333"] } } };

  it("an RS256 token with typ, aud list and an organization claim verifies against an RSA test JWKS", async () => {
    const rsa = await startTestJwks({ alg: "RS256" });
    try {
      const token = await mintAccessToken({ jwks: rsa, typ: "at+jwt", aud: ["setpiece-edge"], claims: { sub: "u1", client_id: "c1", ...org } });
      expect(decodeProtectedHeader(token)).toMatchObject({ alg: "RS256", typ: "at+jwt", kid: rsa.kid });
      const { payload } = await jwtVerify(token, createRemoteJWKSet(new URL(rsa.url)), {
        algorithms: ["RS256"],
        issuer: TEST_ISSUER,
        audience: "setpiece-edge",
        typ: "at+jwt",
      });
      expect(payload["organization"]).toEqual(org.organization);
      expect(payload["client_id"]).toBe("c1");
    } finally {
      await rsa.close();
    }
  });

  it("the options produce typ JWT, HS256 with the public key, expired, no aud and any organization shape", async () => {
    const rsa = await startTestJwks({ alg: "RS256" });
    try {
      expect(decodeProtectedHeader(await mintAccessToken({ jwks: rsa, typ: "JWT" })).typ).toBe("JWT");
      expect(decodeProtectedHeader(await mintAccessToken({ jwks: rsa, alg: "HS256" })).alg).toBe("HS256");
      const expired = body(await mintAccessToken({ jwks: rsa, expiresIn: -120 }));
      expect(Number(expired["exp"])).toBeLessThan(Date.now() / 1000);
      expect(body(await mintAccessToken({ jwks: rsa }))).not.toHaveProperty("aud");
      expect(body(await mintAccessToken({ jwks: rsa, aud: "x", omit: ["aud"] }))).not.toHaveProperty("aud");
      expect(body(await mintAccessToken({ jwks: rsa, claims: { organization: ["dev"] } }))["organization"]).toEqual(["dev"]);
      expect(body(await mintAccessToken({ jwks: rsa, claims: { organization: {} } }))["organization"]).toEqual({});
    } finally {
      await rsa.close();
    }
  });

  it("refuses to sign RS256 with an Ed25519 key, and EdDSA stays the default", async () => {
    await expect(mintAccessToken({ jwks, alg: "RS256" })).rejects.toThrow(/startTestJwks\(\{ alg: "RS256" \}\)/);
    expect(decodeProtectedHeader(await mintAccessToken({ jwks })).alg).toBe("EdDSA");
    expect(jwks.alg).toBe("EdDSA");
  });

  it("mintInternalToken is the EdDSA preset of the same minter and keeps its claims", async () => {
    const t = body(await mintInternalToken({ aud: "svc", tenant: "t1" }, { jwks }));
    expect(t).toMatchObject({ iss: TEST_ISSUER, aud: "svc", tenant: "t1", client_id: "test-client", scope: "test.read" });
  });
});

describe("conformance skip (REQ-5.12)", () => {
  it("the skip reason is the stated text", () => {
    expect(NONE_INTERNAL_SKIP_REASON).toBe("none-internal routes have no token to refuse (REQ-5.12)");
  });
});
