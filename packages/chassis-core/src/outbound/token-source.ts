import Type from "typebox";
import Value from "typebox/value";
import type { Outbound } from "./client.js";

const TokenResponse = Type.Object({ access_token: Type.String({ minLength: 1 }), expires_in: Type.Integer({ minimum: 1 }) });

/** A token is replaced this long before it expires. */
const REFRESH_BEFORE_MS = 5_000;
/** Time budget for the call to edge-auth when the caller gives none. */
const DEFAULT_BUDGET_MS = 2_000;

export interface ServiceTokensOptions {
  /** An outbound client that has an `edgeAuth` target. */
  outbound: Outbound;
  /** The calling service's name: the HTTP Basic user. */
  service: string;
  /** The calling service's client secret, read from its secret file by the service. Never logged. */
  secret: string;
  /** Test hook. */
  now?: () => number;
  /** Time budget for one call to edge-auth. Defaults to 2 s. */
  budgetMs?: number;
}

export interface ServiceTokens {
  /** A service-context token addressed to `audience` for `tenant`; cached until 5 s before it expires. */
  get(audience: string, tenant: string): Promise<string>;
}

/**
 * Gets 60 s service-context tokens from edge-auth's `POST /v1/service-tokens` (D-28; design-checkpoint 4.6) with HTTP Basic,
 * and caches one per audience and tenant. A refusal throws an error that names the audience and the status, never the secret.
 */
export function serviceTokens(options: ServiceTokensOptions): ServiceTokens {
  const now = options.now ?? Date.now;
  const basic = `Basic ${Buffer.from(`${options.service}:${options.secret}`, "utf8").toString("base64")}`;
  const cache = new Map<string, { token: string; expiresAt: number }>();
  const inFlight = new Map<string, Promise<string>>();

  async function fetchToken(audience: string, tenant: string, key: string): Promise<string> {
    const res = await options.outbound.request("edgeAuth", {
      method: "POST",
      path: "/v1/service-tokens",
      headers: { authorization: basic, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ audience, tenant }),
      remainingMs: options.budgetMs ?? DEFAULT_BUDGET_MS,
    });
    if (res.status !== 200) {
      throw new Error(`edge-auth refused a service token for audience "${audience}": status ${res.status}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.body.toString("utf8"));
    } catch {
      throw new Error(`edge-auth answered a service token for audience "${audience}" that is not JSON`);
    }
    if (!Value.Check(TokenResponse, parsed)) {
      throw new Error(`edge-auth answered a service token for audience "${audience}" in an unexpected shape`);
    }
    cache.set(key, { token: parsed.access_token, expiresAt: now() + parsed.expires_in * 1000 - REFRESH_BEFORE_MS });
    return parsed.access_token;
  }

  return {
    async get(audience, tenant) {
      const key = `${audience}\u0000${tenant}`;
      const hit = cache.get(key);
      if (hit !== undefined && hit.expiresAt > now()) return hit.token;
      const pending = inFlight.get(key);
      if (pending !== undefined) return pending;
      const started = fetchToken(audience, tenant, key).finally(() => inFlight.delete(key));
      inFlight.set(key, started);
      return started;
    },
  };
}
