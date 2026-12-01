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

/** The signing algorithms `mintAccessToken` can use. `HS256` signs with the public key's bytes (algorithm confusion). */
export type MintAlg = "EdDSA" | "RS256" | "HS256";

/** How to build any test token with `mintAccessToken`. */
export interface AccessTokenOptions {
  /** The key pair that signs the token; the same `jwks.url` serves its public key. */
  jwks: TestJwks;
  /** The `typ` header. Default `at+jwt`; `JWT` gives an ID-token-like header. */
  typ?: string;
  /** The signing algorithm. Default: the key's own (`jwks.alg`). `RS256` needs an RSA key, `EdDSA` an Ed25519 one. */
  alg?: MintAlg;
  /** The issuer. Default {@link TEST_ISSUER}. */
  iss?: string;
  /** The audience, as a string or a list. Absent means the token has no `aud`. */
  aud?: string | readonly string[];
  /** Any other claims, for example `organization` as Keycloak writes it. They override the defaults (`jti`). */
  claims?: Record<string, unknown>;
  /** Claim names left out of the token. */
  omit?: readonly string[];
  /** Seconds until expiry; negative gives an expired token. Default 60. */
  expiresIn?: number;
}

/** How to build an internal token. Every option except `jwks` makes it a bad token on purpose. */
export interface MintOptions {
  /** The key pair that signs the token; the same `jwks.url` serves its public key. */
  jwks: TestJwks;
  /** The `typ` header. Default `at+jwt`. */
  typ?: string;
  /** The signing algorithm. `HS256` signs with the public key's bytes (algorithm confusion). Default: the key's own. */
  alg?: MintAlg;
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
 * Mints a token with exactly the header and claims asked for, signed EdDSA, RS256 or (as a bad
 * token) HS256. This is the one minter: `mintInternalToken` is its EdDSA preset, and Keycloak-like
 * access tokens (RS256, `typ` `at+jwt`, `aud` a list, an `organization` claim) come from the options
 * (A17). Needs no running identity provider.
 */
export async function mintAccessToken(options: AccessTokenOptions): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const alg = options.alg ?? options.jwks.alg;
  if (alg !== "HS256" && alg !== options.jwks.alg) {
    throw new Error(`cannot sign ${alg} with the ${options.jwks.alg} key of this JWKS; start it with startTestJwks({ alg: "${alg}" })`);
  }
  const payload: Record<string, unknown> = {
    iss: options.iss ?? TEST_ISSUER,
    jti: randomUUID(),
    ...options.claims,
    iat: now,
    exp: now + (options.expiresIn ?? 60),
  };
  if (options.aud !== undefined) payload["aud"] = options.aud;
  for (const name of options.omit ?? []) delete payload[name];

  const header = { alg, typ: options.typ ?? "at+jwt", kid: options.jwks.kid };
  const key = alg === "HS256" ? new TextEncoder().encode(await exportSPKI(options.jwks.publicKey)) : options.jwks.privateKey;
  return new SignJWT(payload).setProtectedHeader(header).sign(key);
}

/**
 * Mints an internal token as edge-auth would, or a bad one on purpose. Fields not in `claims`
 * get fixed test values (`aud` `test-service`, a random `jti`). Needs no running edge-auth.
 */
export async function mintInternalToken(claims: Partial<MintClaims>, options: MintOptions): Promise<string> {
  const { aud, iss, ...rest } = {
    iss: TEST_ISSUER,
    aud: "test-service",
    sub: "11111111-1111-4111-8111-111111111111",
    client_id: "test-client",
    tenant: "22222222-2222-4222-8222-222222222222",
    scope: "test.read",
    jti: randomUUID(),
    ...claims,
  };
  return mintAccessToken({
    jwks: options.jwks,
    ...(options.typ === undefined ? {} : { typ: options.typ }),
    ...(options.alg === undefined ? {} : { alg: options.alg }),
    iss,
    aud: options.aud ?? aud,
    claims: rest,
    ...(options.omit === undefined ? {} : { omit: options.omit }),
    ...(options.expiresIn === undefined ? {} : { expiresIn: options.expiresIn }),
  });
}
