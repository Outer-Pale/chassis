import { ProblemException, problem } from "@outer-pale/chassis-http";
import type { Checks } from "./check.js";
import { objectType } from "./grant.js";
import type { AggregateTypes } from "./grant.js";
import { MARGIN_MS, remainingMs } from "./revoke.js";
import type { RevokeTarget, VersionReader } from "./revoke.js";

/** What `authz.requireStored` is. */
export type RequireStored = (request: object, relation: string, target: RevokeTarget) => Promise<void>;

export interface RequireStoredDeps {
  readonly service: string;
  readonly types?: AggregateTypes;
  /** Every relation the service declared, as `type#relation`. */
  readonly declared: ReadonlySet<string>;
  /** Returns the reader, or throws when it cannot (no database bound yet). */
  readonly versions: () => VersionReader;
  readonly require: Checks["require"];
  readonly now?: () => number;
}

/**
 * `authz.requireStored`, run in a route before `db.tx` (chassis ADR 0008 R1: no network call with a transaction open).
 * The row is read for the caller's tenant with the revoke's short read, which holds one pool connection and releases it
 * before OpenFGA is asked; no row (another tenant's included) is a 404 with no check and no audit. Then `require` runs on
 * the row as an object of the caller's tenant, so a refusal is a 403 audited as usual. A request with no verified caller
 * goes straight to `require`, which refuses it without an audit. A spent budget is a 504 with no read; an undeclared
 * relation is a programmer error and throws before anything is read.
 */
export function createRequireStored(deps: RequireStoredDeps): RequireStored {
  const now = deps.now ?? Date.now;
  return async (request, relation, target) => {
    const type = objectType(deps.service, target.aggregate.type, deps.types);
    if (!deps.declared.has(`${type}#${relation}`)) {
      throw new Error(`authz.requireStored: relation "${relation}" on type "${type}" is not declared in authz({ relations })`);
    }
    const tenant = (request as { caller?: { tenant?: unknown } }).caller?.tenant;
    if (typeof tenant === "string" && tenant !== "") {
      const left = remainingMs(request, now) - MARGIN_MS;
      if (!(left > 0)) throw new ProblemException(problem("deadline-exceeded", 504, { retryable: false }));
      const stored = await deps.versions()(tenant, target.aggregate, target.id, left);
      if (stored === undefined) throw new ProblemException(problem("not-found", 404));
    }
    await deps.require(request, relation, { type, id: target.id, tenant: typeof tenant === "string" ? tenant : "" });
  };
}
