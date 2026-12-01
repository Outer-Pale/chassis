import { randomUUID } from "node:crypto";
import { exportSPKI, SignJWT } from "jose";
import type { TestJwks } from "./jwks.js";

/** The claims of an internal token (see `InternalTokenClaims` in chassis-http). */
export interface MintClaims {
  iss: string;
  aud: string;
  sub: string;
  client_id: string;
  tenant: string;
  scope: string;
  jti: string;
}

/** How to build a token. Every option except `jwks` makes it a bad token on purpose. */
export interface MintOptions {
  /** The key pair that signs the token; the same `jwks.url` serves its public key. */
  jwks: TestJwks;
  /** The `typ` header. Default `at+jwt`. */
  typ?: string;
  /** The signing algorithm. `HS256` signs with the public key's bytes (algorithm confusion). Default `EdDSA`. */
  alg?: "EdDSA" | "HS256";
  /** Overrides `claims.aud`. */
  aud?: string;
  /** Claim names left out of the token. */
  omit?: readonly (keyof MintClaims | "iat" | "exp")[];
  /** Seconds until expiry; negative gives an expired token. Default 60. */
  expiresIn?: number;
}

/** The issuer a service accepts by default (D-06). */
export const TEST_ISSUER = "http://edge-auth:8080";

/**
 * Mints an internal token as edge-auth would, or a bad one on purpose. Fields not in `claims`
 * get fixed test values (`aud` `test-service`, a random `jti`). Needs no running edge-auth.
 */
export async function mintInternalToken(claims: Partial<MintClaims>, options: MintOptions): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    iss: TEST_ISSUER,
    aud: "test-service",
    sub: "11111111-1111-4111-8111-111111111111",
    client_id: "test-client",
    tenant: "22222222-2222-4222-8222-222222222222",
    scope: "test.read",
    jti: randomUUID(),
    ...claims,
    iat: now,
    exp: now + (options.expiresIn ?? 60),
  };
  if (options.aud !== undefined) payload["aud"] = options.aud;
  for (const name of options.omit ?? []) delete payload[name];

  const alg = options.alg ?? "EdDSA";
  const header = { alg, typ: options.typ ?? "at+jwt", kid: options.jwks.kid };
  const key =
    alg === "HS256"
      ? new TextEncoder().encode(await exportSPKI(options.jwks.publicKey))
      : options.jwks.privateKey;
  return new SignJWT(payload).setProtectedHeader(header).sign(key);
}
