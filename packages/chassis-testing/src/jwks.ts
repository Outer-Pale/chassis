import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { calculateJwkThumbprint, exportJWK, generateKeyPair, type JWK } from "jose";

/** The key type of a test JWKS: Ed25519 for internal tokens, RSA for Keycloak-like access tokens (A17). */
export type TestJwksAlg = "EdDSA" | "RS256";

/** A test JWKS server and the key pair behind it. */
export interface TestJwks {
  /** The algorithm of the key: `EdDSA` (Ed25519) or `RS256` (RSA, 2048 bits). */
  readonly alg: TestJwksAlg;
  /** The URL that serves the key set, for a service's `auth.jwksUrl`. */
  readonly url: string;
  /** The key id: the RFC 7638 thumbprint of the public key. */
  readonly kid: string;
  /** The public key as a JWK. */
  readonly publicJwk: JWK;
  /** The signing key. Used by `mintInternalToken`. */
  readonly privateKey: CryptoKey;
  /** The public key, for tests that build a bad token from it. */
  readonly publicKey: CryptoKey;
  /** The request paths the server has answered, in order. */
  readonly requests: readonly string[];
  /** Stops the server. */
  close(): Promise<void>;
}

/**
 * Starts a JWKS server on an ephemeral port on 127.0.0.1 with one key: Ed25519 by default, RSA with
 * `{ alg: "RS256" }`. It stands in for edge-auth's `/.well-known/jwks.json` (or Keycloak's certs endpoint).
 * The server does not keep the process alive.
 */
export async function startTestJwks(options: { alg?: TestJwksAlg } = {}): Promise<TestJwks> {
  const alg = options.alg ?? "EdDSA";
  const { publicKey, privateKey } =
    alg === "RS256"
      ? await generateKeyPair("RS256", { modulusLength: 2048, extractable: true })
      : await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const publicJwk = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(publicJwk);
  const body = JSON.stringify({ keys: [{ ...publicJwk, kid, alg, use: "sig" }] });
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    requests.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  const { port } = server.address() as AddressInfo;
  return {
    alg,
    url: `http://127.0.0.1:${port}/.well-known/jwks.json`,
    kid,
    publicJwk,
    privateKey,
    publicKey,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
