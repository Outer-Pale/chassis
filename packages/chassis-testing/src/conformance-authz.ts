import { randomUUID } from "node:crypto";
import type { OutboxRecord } from "./outbox-assert.js";
import { TENANT_A, type SeededRows } from "./conformance-tenancy.js";

const TOKEN_HEADER = "x-chassis-internal-token";

/** The names of the authz checks, as the run log prints them. */
export const AUTHZ_CHECK_NAMES = {
  relationsDeclared: "authz: relations declare sensitivity",
  refusalAuditOnce: "authz: one refusal audit per minute",
  crossTenantNoCall: "authz: cross-tenant check makes no OpenFGA call",
  callersService: "authz: service route refuses a person",
  callersPerson: "authz: person route refuses a service",
} as const;

/** One relation of the exported `authz` block (`declarations().authz.relations`). */
export interface AuthzRelationDeclaration {
  type: string;
  relation: string;
  sensitive?: unknown;
}

/** A route the authz checks call. `{id}` in `url` stands for a seeded row id. */
export interface AuthzRoute {
  method: string;
  url: string;
  payload?: unknown;
}

/**
 * The `conformance({ authz })` option. It needs `database` and `aggregate`: the checks use the seeded rows of
 * {@link TENANT_A} and the other tenant, and read the service's outbox. chassis-testing imports no chassis-authz (D-08):
 * the service is driven over HTTP, and the fake OpenFGA's request log says whether a check was asked.
 */
export interface ConformanceAuthz {
  /** The service's exported authz block, for example `service.declarations().authz`. */
  declaration: { relations: readonly AuthzRelationDeclaration[] } | undefined;
  /**
   * The fake OpenFGA the service was built against. A getter, because the service's test starts the fake in its own
   * `beforeAll`. The suite's people hold no tuple in it, so every check they cause is refused.
   */
  fakeOpenFga(): { requests(): readonly unknown[] };
  /** A route that runs a permission check on the aggregate row `{id}` and answers 403 when OpenFGA says no. */
  refusedRoute: AuthzRoute;
  /** A route that reads the aggregate row `{id}`; called as tenant A on tenant B's row, it must refuse before any OpenFGA call. */
  crossTenantRoute: AuthzRoute;
  /** A route declared `callers: "service"`. Absent, its check is skipped with the reason in its name. */
  serviceRoute?: AuthzRoute;
  /** A route declared `callers: "person"`. Absent, its check is skipped with the reason in its name. */
  personRoute?: AuthzRoute;
}

/** What the checks need at run time. */
export interface AuthzCheckContext {
  /** The service name; the refusal audit type is `<service>.audit.refusal.v1`. */
  service: string;
  call(method: string, url: string, headers: Record<string, string>, payload?: unknown): Promise<{ statusCode: number; headers: Record<string, unknown>; body: string }>;
  /** A valid internal token addressed to the service, with these claims. */
  token(claims: { tenant: string; sub: string; client_id: string }): Promise<string>;
  /** The service's whole outbox. */
  readOutbox(): Promise<OutboxRecord[]>;
  /** The number of calls the fake OpenFGA has received so far. */
  openFgaCalls(): number;
  /** The rows seeded for tenant A and tenant B. */
  seeded: SeededRows;
}

/** One named authz check. `skip` holds the reason when it cannot run. */
export interface AuthzCheck {
  name: string;
  skip?: string;
  /** Returns the failures, each starting with the check's name; an empty list is a pass. */
  run(ctx: AuthzCheckContext): Promise<string[]>;
}

const withId = (url: string, id: string): string => url.replace("{id}", id);
const person = (tenant: string) => ({ tenant, sub: randomUUID(), client_id: "conformance-client" });
const SERVICE_CALLER = "svc:conformance-caller";

/** `authz: relations declare sensitivity`. Every relation in the exported authz block says whether it is sensitive. */
export function checkRelationsDeclared(declaration: ConformanceAuthz["declaration"]): string[] {
  const name = AUTHZ_CHECK_NAMES.relationsDeclared;
  if (declaration === undefined || !Array.isArray(declaration.relations)) return [`${name}: the service exports no authz block with relations`];
  if (declaration.relations.length === 0) return [`${name}: the authz block declares no relation`];
  return declaration.relations
    .filter((r) => typeof r.sensitive !== "boolean")
    .map((r) => `${name}: ${r.type}#${r.relation} has no sensitive flag`);
}

/**
 * `authz: one refusal audit per minute`. Two refusals of the same person, action and object answer 403 twice and add
 * exactly one `<service>.audit.refusal.v1` row to the outbox (D-11). A fresh person, so no earlier test shares the window.
 */
export async function checkRefusalAuditOnce(ctx: AuthzCheckContext, route: AuthzRoute): Promise<string[]> {
  const name = AUTHZ_CHECK_NAMES.refusalAuditOnce;
  const type = `${ctx.service}.audit.refusal.v1`;
  const before = new Set((await ctx.readOutbox()).map((r) => r.seq));
  const token = await ctx.token(person(TENANT_A));
  const url = withId(route.url, ctx.seeded.a);
  const failures: string[] = [];
  for (const attempt of [1, 2]) {
    const res = await ctx.call(route.method, url, { [TOKEN_HEADER]: token }, route.payload);
    if (res.statusCode !== 403) failures.push(`${name}: refusal ${attempt} of ${route.method} ${route.url} answered ${res.statusCode}, not 403`);
  }
  const added = (await ctx.readOutbox()).filter((r) => !before.has(r.seq) && r.type === type);
  if (added.length !== 1) failures.push(`${name}: two refusals in a minute wrote ${added.length} ${type} row(s), not one`);
  return failures;
}

/** `authz: cross-tenant check makes no OpenFGA call`. Tenant A reading tenant B's row gets 404 or 403, and OpenFGA is never asked. */
export async function checkCrossTenantNoCall(ctx: AuthzCheckContext, route: AuthzRoute): Promise<string[]> {
  const name = AUTHZ_CHECK_NAMES.crossTenantNoCall;
  const calls = ctx.openFgaCalls();
  const res = await ctx.call(route.method, withId(route.url, ctx.seeded.b), { [TOKEN_HEADER]: await ctx.token(person(TENANT_A)) }, route.payload);
  const failures: string[] = [];
  if (res.statusCode !== 404 && res.statusCode !== 403) failures.push(`${name}: ${route.method} ${route.url} on another tenant's row answered ${res.statusCode}, not 404 or 403`);
  const made = ctx.openFgaCalls() - calls;
  if (made !== 0) failures.push(`${name}: ${made} OpenFGA call(s) made for another tenant's object`);
  return failures;
}

/** `authz: service route refuses a person`. A person's token on a `callers: "service"` route answers 403. */
export async function checkServiceRouteRefusesPerson(ctx: AuthzCheckContext, route: AuthzRoute): Promise<string[]> {
  const name = AUTHZ_CHECK_NAMES.callersService;
  const res = await ctx.call(route.method, withId(route.url, ctx.seeded.a), { [TOKEN_HEADER]: await ctx.token(person(TENANT_A)) }, route.payload);
  return res.statusCode === 403 ? [] : [`${name}: ${route.method} ${route.url} answered a person's token with ${res.statusCode}, not 403`];
}

/** `authz: person route refuses a service`. A service token (`sub` = `client_id` = `svc:<name>`) on a `callers: "person"` route answers 403. */
export async function checkPersonRouteRefusesService(ctx: AuthzCheckContext, route: AuthzRoute): Promise<string[]> {
  const name = AUTHZ_CHECK_NAMES.callersPerson;
  const token = await ctx.token({ tenant: TENANT_A, sub: SERVICE_CALLER, client_id: SERVICE_CALLER });
  const res = await ctx.call(route.method, withId(route.url, ctx.seeded.a), { [TOKEN_HEADER]: token }, route.payload);
  return res.statusCode === 403 ? [] : [`${name}: ${route.method} ${route.url} answered a service token with ${res.statusCode}, not 403`];
}

/** The authz checks for `options`, in the order the suite runs them (CONTEXT D-32). */
export function authzChecks(options: ConformanceAuthz): AuthzCheck[] {
  const { serviceRoute, personRoute } = options;
  return [
    { name: AUTHZ_CHECK_NAMES.relationsDeclared, run: async () => checkRelationsDeclared(options.declaration) },
    { name: AUTHZ_CHECK_NAMES.refusalAuditOnce, run: (ctx) => checkRefusalAuditOnce(ctx, options.refusedRoute) },
    { name: AUTHZ_CHECK_NAMES.crossTenantNoCall, run: (ctx) => checkCrossTenantNoCall(ctx, options.crossTenantRoute) },
    serviceRoute === undefined
      ? { name: AUTHZ_CHECK_NAMES.callersService, skip: 'no route declared callers "service" was given', run: async () => [] }
      : { name: AUTHZ_CHECK_NAMES.callersService, run: (ctx) => checkServiceRouteRefusesPerson(ctx, serviceRoute) },
    personRoute === undefined
      ? { name: AUTHZ_CHECK_NAMES.callersPerson, skip: 'no route declared callers "person" was given', run: async () => [] }
      : { name: AUTHZ_CHECK_NAMES.callersPerson, run: (ctx) => checkPersonRouteRefusesService(ctx, personRoute) },
  ];
}
