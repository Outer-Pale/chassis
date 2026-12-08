import { decodeJwt, decodeProtectedHeader } from "jose";
import type { ConformanceService, InjectableService } from "@outer-pale/chassis-testing";
import { fixtureService } from "./conformance-svc.js";

/**
 * One fault per check that conformance() makes inline (ADR 0026: each check is proven against a deliberately
 * broken example). Each fault breaks exactly the rule its check holds, so only that check may fail.
 */
export const IDENTITY_FAULTS = {
  "identity: forged header ignored": "forged-header",
  "identity: ID token refused": "id-token",
  "identity: wrong aud refused": "wrong-aud",
  "identity: HS256 refused": "hs256",
  "problem: shape": "problem-shape",
  "deadline: 504": "no-deadline",
} as const;

export type IdentityFault = (typeof IDENTITY_FAULTS)[keyof typeof IDENTITY_FAULTS];

const TOKEN_HEADER = "x-chassis-internal-token";
const AUDIENCE = "fixture-svc";
const served = { statusCode: 200, headers: { "content-type": "application/json" }, body: "{}" };

function tokenParts(headers: Record<string, string>): { typ?: string; alg?: string; aud?: unknown } | undefined {
  const token = headers[TOKEN_HEADER];
  if (token === undefined) return undefined;
  const header = decodeProtectedHeader(token);
  return { typ: header.typ, alg: header.alg, aud: decodeJwt(token).aud };
}

/** Wraps the passing fixture service so that it breaks one rule. */
function faulty(app: InjectableService, fault: IdentityFault): InjectableService {
  return {
    close: () => app.close(),
    async inject(options) {
      const headers = options.headers ?? {};
      const token = tokenParts(headers);
      if (fault === "forged-header" && token === undefined && headers["x-user-id"] !== undefined) return served;
      if (fault === "id-token" && token?.typ === "JWT") return served;
      if (fault === "wrong-aud" && token !== undefined && token.aud !== AUDIENCE && !(Array.isArray(token.aud) && token.aud.includes(AUDIENCE))) return served;
      if (fault === "hs256" && token?.alg === "HS256") return served;
      if (fault === "no-deadline" && headers["x-chassis-budget-ms"] === "0") {
        const { "x-chassis-budget-ms": _spent, ...rest } = headers;
        return app.inject({ ...options, headers: rest });
      }
      const res = await app.inject(options);
      if (fault === "problem-shape" && res.statusCode === 401) {
        const { code: _code, ...body } = JSON.parse(res.body) as Record<string, unknown>;
        return { ...res, body: JSON.stringify(body) };
      }
      return res;
    },
  };
}

/** The passing fixture service with one fault, named so the run log shows which. */
export function brokenService(fault: IdentityFault): ConformanceService {
  return {
    name: `broken-${fault}`,
    audience: AUDIENCE,
    build: async (jwks) => faulty(await fixtureService.build(jwks), fault),
  };
}
