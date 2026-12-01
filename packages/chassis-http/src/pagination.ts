import { createHmac, timingSafeEqual } from "node:crypto";
import { problem, ProblemException } from "./problem.js";

const sign = (payload: string, key: string): Buffer => createHmac("sha256", key).update(payload).digest();

const invalid = (): ProblemException =>
  new ProblemException(
    problem("invalid-page-token", 400, {
      detail: "The page token is not valid.",
      errors: [{ pointer: "/pageToken", detail: "not a token this service issued" }],
    }),
  );

/**
 * Signs a pagination cursor (REQ-4.10): `base64url(cursor).base64url(HMAC-SHA256)`. `key` is a
 * declared secret setting of the service (read by the config loader from its secret file).
 */
export function encodePageToken(cursor: string, key: string): string {
  const payload = Buffer.from(cursor, "utf8").toString("base64url");
  return `${payload}.${sign(payload, key).toString("base64url")}`;
}

/** Returns the cursor of a token {@link encodePageToken} made with the same key; anything else throws a 400 Problem. */
export function decodePageToken(token: string, key: string): string {
  const parts = token.split(".");
  if (parts.length !== 2) throw invalid();
  const [payload, mac] = parts as [string, string];
  const given = Buffer.from(mac, "base64url");
  const expected = sign(payload, key);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw invalid();
  return Buffer.from(payload, "base64url").toString("utf8");
}
