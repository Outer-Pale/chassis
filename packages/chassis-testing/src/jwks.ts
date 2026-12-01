import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { calculateJwkThumbprint, exportJWK, generateKeyPair, type JWK } from "jose";

/** A test JWKS server and the Ed25519 key pair behind it. */
export interface TestJwks {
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
 * Starts a JWKS server on an ephemeral port on 127.0.0.1 with one Ed25519 key.
 * It stands in for edge-auth's `/.well-known/jwks.json`. The server does not keep the process alive.
 */
export async function startTestJwks(): Promise<TestJwks> {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const publicJwk = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(publicJwk);
  const body = JSON.stringify({ keys: [{ ...publicJwk, kid, alg: "EdDSA", use: "sig" }] });
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    requests.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  const { port } = server.address() as AddressInfo;
  return {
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
