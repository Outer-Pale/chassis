import { jwtVerify } from "jose";
import pg from "pg";
import type { ConformanceConnection } from "../../src/conformance-tenancy.js";
import type { AuthzRelationDeclaration } from "../../src/conformance-authz.js";
import type { InjectableService } from "../../src/conformance.js";
import { TEST_ISSUER } from "../../src/minter.js";
import type { TestJwks } from "../../src/jwks.js";

/**
 * A stand-in service for the authz conformance checks. It imports no chassis-http, chassis-db or chassis-authz (D-07,
 * D-08: chassis-testing must not depend on the packages it checks), so it does by hand what a service built on them
 * does: verify the internal token, read the row in the caller's tenant, ask OpenFGA, refuse with 403, and write one
 * `<service>.audit.refusal.v1` outbox row per person, action and object per minute. Each `broken` flag undoes one rule.
 */
export interface AuthzFixtureFaults {
  /** Exports a relation with no `sensitive` flag. */
  relationWithoutSensitivity?: boolean;
  /** Writes a refusal audit row for every refusal, not one per minute. */
  auditEveryRefusal?: boolean;
  /** Asks OpenFGA before it looks for the row in the caller's tenant. */
  checkBeforeTenant?: boolean;
  /** Serves a person on the `callers: "service"` route. */
  servePersonOnServiceRoute?: boolean;
  /** Serves a service on the `callers: "person"` route. */
  serveServiceOnPersonRoute?: boolean;
}

export interface AuthzFixtureOptions {
  service: string;
  jwks: TestJwks;
  /** Where the fixture writes and reads; it acts as the superuser, standing in for the chassis' roles. */
  db?: ConformanceConnection;
  openfga: { url: string; storeId: string; presharedKey: string };
  faults?: AuthzFixtureFaults;
}

/** The routes the fixture serves. */
export const FIXTURE_ROUTES = {
  read: { method: "GET", url: "/v1/things/{id}" },
  serviceOnly: { method: "POST", url: "/v1/service-only", payload: {} },
  personOnly: { method: "GET", url: "/v1/person-only" },
} as const;

const WINDOW_MS = 60_000;
const SERVICE_SUB = /^svc:[a-z][a-z0-9-]*$/;

export function fixtureDeclaration(faults: AuthzFixtureFaults = {}): { relations: AuthzRelationDeclaration[] } {
  return {
    relations: [
      { type: "thing", relation: "can_read", sensitive: false },
      faults.relationWithoutSensitivity === true ? { type: "thing", relation: "can_share" } : { type: "thing", relation: "can_share", sensitive: true },
    ],
  };
}

type Reply = { statusCode: number; headers: Record<string, unknown>; body: string };
const reply = (statusCode: number, body: unknown): Reply => ({
  statusCode,
  headers: { "content-type": statusCode >= 400 ? "application/problem+json" : "application/json" },
  body: JSON.stringify(body),
});

export function buildAuthzFixture(options: AuthzFixtureOptions): InjectableService {
  const faults = options.faults ?? {};
  const pool = options.db === undefined ? undefined : new pg.Pool({ ...options.db, user: "postgres", max: 2 });
  const refused = new Map<string, number>();

  const askOpenFga = async (user: string, relation: string, object: string): Promise<boolean> => {
    const res = await fetch(`${options.openfga.url}/stores/${options.openfga.storeId}/check`, {
      method: "POST",
      headers: { authorization: `Bearer ${options.openfga.presharedKey}`, "content-type": "application/json" },
      body: JSON.stringify({ tuple_key: { user, relation, object } }),
    });
    return ((await res.json()) as { allowed?: boolean }).allowed === true;
  };

  const refuse = async (claims: { sub: string; tenant: string }, action: string, object: string): Promise<Reply> => {
    const key = `${claims.sub}|${action}|${object}`;
    const last = refused.get(key);
    if (faults.auditEveryRefusal === true || last === undefined || Date.now() - last >= WINDOW_MS) {
      refused.set(key, Date.now());
      await pool?.query(
        `insert into chassis_outbox (id, kind, topic, aggregateid, type, payload, ce_subject, ce_dataschema, ce_tenantid, ce_authtype, ce_authid)
         values (gen_random_uuid(), 'audit', $1, $2, $3, $4, $2, 'https://example.test/s', $5, 'app_user', $2)`,
        [`audit.${options.service}`, claims.sub, `${options.service}.audit.refusal.v1`, JSON.stringify({ action, object, reason: "denied" }), claims.tenant],
      );
    }
    return reply(403, { code: "forbidden", status: 403 });
  };

  return {
    async inject(req) {
      const token = req.headers?.["x-chassis-internal-token"];
      if (token === undefined) return reply(401, { code: "unauthenticated", status: 401 });
      let claims: { sub: string; client_id: string; tenant: string };
      try {
        claims = (await jwtVerify(token, options.jwks.publicKey, { issuer: TEST_ISSUER, audience: options.service, typ: "at+jwt" })).payload as typeof claims;
      } catch {
        return reply(401, { code: "unauthenticated", status: 401 });
      }
      const isService = claims.sub === claims.client_id && SERVICE_SUB.test(claims.sub);

      if (req.method === FIXTURE_ROUTES.serviceOnly.method && req.url === FIXTURE_ROUTES.serviceOnly.url) {
        if (!isService && faults.servePersonOnServiceRoute !== true) return reply(403, { code: "forbidden", status: 403 });
        return reply(200, { ok: true });
      }
      if (req.method === FIXTURE_ROUTES.personOnly.method && req.url === FIXTURE_ROUTES.personOnly.url) {
        if (isService && faults.serveServiceOnPersonRoute !== true) return reply(403, { code: "forbidden", status: 403 });
        return reply(200, { ok: true });
      }
      const match = /^\/v1\/things\/([0-9a-f-]+)$/.exec(req.url);
      if (req.method === "GET" && match?.[1] !== undefined) {
        if (pool === undefined) throw new Error("fixture: the read route needs a database");
        const id = match[1];
        const object = `thing:${id}`;
        if (faults.checkBeforeTenant === true && !(await askOpenFga(claims.sub, "can_read", object))) return refuse(claims, "can_read", object);
        const row = await pool.query("select id from things where tenant_id = $1 and id = $2", [claims.tenant, id]);
        if (row.rows.length === 0) return reply(404, { code: "not-found", status: 404 });
        if (!(await askOpenFga(claims.sub, "can_read", object))) return refuse(claims, "can_read", object);
        return reply(200, { id });
      }
      return reply(404, { code: "not-found", status: 404 });
    },
    async close() {
      await pool?.end();
    },
  };
}
