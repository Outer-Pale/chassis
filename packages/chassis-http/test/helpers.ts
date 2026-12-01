import { mintInternalToken, startTestJwks, TEST_ISSUER } from "@outer-pale/chassis-testing";

/** One test JWKS for the whole test file, the auth options that point at it, and a valid token for the audience `t`. */
export const jwks = await startTestJwks();
export const AUDIENCE = "t";
export const auth = { audience: AUDIENCE, issuer: TEST_ISSUER, jwksUrl: jwks.url };
export const token = await mintInternalToken({ aud: AUDIENCE }, { jwks });
/** Headers of a valid call. */
export const authed = { "x-chassis-internal-token": token } as const;
