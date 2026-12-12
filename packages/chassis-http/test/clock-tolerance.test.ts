import { randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import { afterAll, describe, expect, it } from "vitest";
import { startTestJwks, TEST_ISSUER } from "@outer-pale/chassis-testing";
import { createInternalTokenVerifier } from "@outer-pale/chassis-http";

// Internal tokens allow 5 s of clock difference (Harry, 12 Dec 2026), on every time claim jose checks: exp, iat in the
// future, and the 60 s maximum age.
const jwks = await startTestJwks();
const AUDIENCE = "t";
const verify = createInternalTokenVerifier({ audience: AUDIENCE, issuer: TEST_ISSUER, jwksUrl: jwks.url });

afterAll(() => jwks.close());

/** A good internal token whose iat and exp are the given offsets in seconds from now. */
async function token(iatOffset: number, expOffset: number): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: TEST_ISSUER,
    aud: AUDIENCE,
    sub: "11111111-1111-4111-8111-111111111111",
    client_id: "test-client",
    tenant: "22222222-2222-4222-8222-222222222222",
    scope: "test.read",
    jti: randomUUID(),
    iat: now + iatOffset,
    exp: now + expOffset,
  })
    .setProtectedHeader({ alg: jwks.alg, typ: "at+jwt", kid: jwks.kid })
    .sign(jwks.privateKey);
}

const outcome = async (t: string): Promise<"accepted" | number> => {
  try {
    await verify(t);
    return "accepted";
  } catch (e) {
    return (e as { statusCode?: number; status?: number }).statusCode ?? (e as { status?: number }).status ?? -1;
  }
};

describe("internal token clock tolerance is 5 s", () => {
  it("accepts tokens within 5 s of the verifier's clock: just expired, issued slightly ahead, just over 60 s old", async () => {
    expect(await outcome(await token(-58, -2))).toBe("accepted");
    expect(await outcome(await token(2, 60))).toBe("accepted");
    expect(await outcome(await token(-62, 10))).toBe("accepted");
  });

  it("refuses tokens beyond 5 s that a 30 s tolerance let through: iat 15 s ahead, 70 s old, expired 15 s ago", async () => {
    expect(await outcome(await token(15, 60))).not.toBe("accepted");
    expect(await outcome(await token(-70, 10))).not.toBe("accepted");
    expect(await outcome(await token(-50, -15))).not.toBe("accepted");
  });
});
