import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AuthzInput, Outbound, ServiceTokens } from "@outer-pale/chassis-core";
import type { Db, TxExtension } from "@outer-pale/chassis-db";
import type { CommandTarget } from "@outer-pale/chassis-events";
import { refusalAuditType } from "./audit-type.js";
import type { RefusalAuditType } from "./audit-type.js";
import type { AggregateTypes, GrantTrxExtras } from "./grant.js";
import { createChecks } from "./check.js";
import type { Checks } from "./check.js";
import { PERMISSIONS_SCHEMAS_DIR, grantExtension } from "./grant.js";
import type { GrantLogger } from "./grant.js";
import { compareModule, readModuleRelations } from "./model-module.js";
import { openFgaHttp } from "./openfga-http.js";
import { createRefusalWindow, recordRefusal } from "./refusal.js";
import { checkRevokesTouched, createRevoke, storedVersionReader } from "./revoke.js";
import type { Revoke } from "./revoke.js";
import { createRequireStored } from "./stored.js";
import type { RequireStored } from "./stored.js";
import type { RefusalCounter } from "./refusal.js";
import type { AuthzSettingsType } from "./settings.js";

export interface AuthzOptions {
  /** The service name. */
  readonly service: string;
  /** An outbound client with an `openfga` target. */
  readonly outbound: Outbound;
  /** The loaded `authz` settings. */
  readonly settings: AuthzSettingsType;
  /** The OpenFGA preshared key, read from its secret file by the service. Never logged. */
  readonly key: string;
  /** Every relation this service checks or grants, with its sensitivity: all the model module defines, and any it uses from `baseSource`. */
  readonly relations: AuthzInput["relations"];
  /** The model module's path relative to the service directory, as written to the declarations (for example `src/authz/model.fga`). */
  readonly model: string;
  /** The directory `model` is relative to. Defaults to the working directory. */
  readonly serviceDir?: string;
  /** The module's text, when the image does not carry the file. Takes the place of reading `model`. */
  readonly modelSource?: string;
  /** The text of the platform's base module (`fga/base.fga`). Needed only to declare a relation it defines, such as `tenant#admin`. */
  readonly baseSource?: string;
  /**
   * OpenFGA types by aggregate type, for an aggregate that is not `<service>_<aggregate>`: `{ organisation: "tenant" }`
   * makes grants, revokes and `requireStored` on it use `tenant:<row id>`. `permissions` still refuses a type the
   * platform index does not give to this service.
   */
  readonly types?: AggregateTypes;
  /** Service-context tokens for `permissions` (chassis-core `serviceTokens`): the direct `POST /v1/grants`. Needed by `trx.grant`. */
  readonly tokens?: ServiceTokens;
  /** Where a failed direct grant is logged. Defaults to a chassis logger for `service`. */
  readonly logger?: GrantLogger;
  /** Clock and counter of the refusal window, for tests. */
  readonly refusals?: { readonly now?: () => number; readonly counter?: RefusalCounter };
}

/** What the service passes into `events({...})`: the audit types `authz()` writes and the `permissions` command target. */
export interface AuthzEventsOptions {
  readonly audits: readonly RefusalAuditType[];
  /** `permissions`, with chassis-authz's own wire schemas (D-13, D-16). */
  readonly commandTargets: { readonly permissions: CommandTarget };
}

/** What `authz()` returns. `declaration` goes to `defineService({ authz })`. */
export interface Authz extends Checks {
  readonly declaration: AuthzInput;
  /** Spread into `events({...})`: declares `<svc>.audit.refusal.v1` (D-11) and the `permissions` command target (D-13). Merge your own `audits` and `commandTargets` with it. */
  readonly eventsOptions: AuthzEventsOptions;
  /**
   * Pass to `createDb({ extensions })` with the events extension: adds `trx.grant` (see {@link GrantTrxExtras}) and, at
   * commit, fails a transaction that does not change an aggregate `revoke` was called on for its request.
   */
  readonly extension: TxExtension;
  /**
   * Revoke `relation` for `user` on one aggregate row, in a route before `db.tx` (D-14): Idempotency-Key and `If-Match`
   * required, the stored version read and compared, then `POST /v1/revokes` at that version plus one. Throws the
   * request's Problem when anything fails, so the change never happens without its revoke. Needs `useDb` and `tokens`.
   */
  readonly revoke: Revoke;
  /**
   * `require` on one aggregate row, in a route before `db.tx`: the row is read for the caller's tenant with a short read
   * that releases its connection before OpenFGA is asked (404 when there is none), then checked. Use it on every route
   * that changes or shares a row, so no check holds a pool connection (chassis ADR 0008 R1). Needs `useDb`.
   */
  readonly requireStored: RequireStored;
  /**
   * The service's database, built with the events extension that took `eventsOptions`. `require` writes its refusal
   * audit through it; a refusal before this is called is an error.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  useDb(db: Db<any>): void;
}

/**
 * Registers a service's permission checks. Fails at start-up, listing every problem, when the service's model module
 * defines a relation that is not declared (with its sensitivity) or a declared relation is in neither the module nor
 * `baseSource` (D-10).
 * Checks go to OpenFGA through the outbound client's `openfga` target, so the breaker applies, and fail closed (D-12).
 */
export function authz(options: AuthzOptions): Authz {
  const source = options.modelSource ?? readFileSync(join(options.serviceDir ?? process.cwd(), options.model), "utf8");
  const problems = compareModule(
    readModuleRelations(source),
    options.relations.map((r) => ({ type: r.type, relation: r.relation })),
    readModuleRelations(options.baseSource ?? ""),
  );
  if (problems.length > 0) {
    throw new Error(`${options.service}: authz() found ${problems.length} problem(s) with the model module:\n- ${problems.join("\n- ")}`);
  }
  const http = openFgaHttp({ outbound: options.outbound, storeId: options.settings.storeId, modelId: options.settings.modelId, key: options.key });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let db: Db<any> | undefined;
  const window = createRefusalWindow({ service: options.service, ...options.refusals });
  const checks = createChecks(http, options.relations, async (refused) => {
    if (db === undefined) throw new Error(`${options.service}: authz.require refused a check before authz.useDb(db) was called, so the refusal cannot be audited`);
    const tenant = (refused.ctx as { caller?: { tenant?: unknown } }).caller?.tenant;
    // No tenant means no verified caller and no record to attribute it to: refused without an audit.
    if (typeof tenant !== "string" || tenant === "") return;
    if (!window.take(refused.actor, refused.relation, refused.object)) return;
    try {
      await recordRefusal({ db, ctx: refused.ctx, action: refused.relation, object: refused.object, reason: refused.reason });
    } catch (error) {
      window.forget(refused.actor, refused.relation, refused.object);
      throw error;
    }
  });
  const declared = new Set(options.relations.map((r) => `${r.type}#${r.relation}`));
  const grants = grantExtension({
    service: options.service,
    types: options.types,
    declared,
    outbound: options.outbound,
    tokens: options.tokens,
    logger: options.logger,
    markWrite: (ctx) => checks.markWrite(ctx),
  });
  const revoke = createRevoke({
    service: options.service,
    types: options.types,
    declared,
    outbound: options.outbound,
    tokens: options.tokens,
    versions: () => {
      if (db === undefined) throw new Error(`${options.service}: authz.revoke was called before authz.useDb(db)`);
      return storedVersionReader(db);
    },
    markWrite: (ctx) => checks.markWrite(ctx),
  });
  const requireStored = createRequireStored({
    service: options.service,
    types: options.types,
    declared,
    versions: () => {
      if (db === undefined) throw new Error(`${options.service}: authz.requireStored was called before authz.useDb(db)`);
      return storedVersionReader(db);
    },
    require: (ctx, relation, object) => checks.require(ctx, relation, object),
  });
  return {
    ...checks,
    declaration: { calls: ["permissions"], model: options.model, relations: structuredClone(options.relations) },
    eventsOptions: { audits: [refusalAuditType(options.service)], commandTargets: { permissions: { schemasDir: PERMISSIONS_SCHEMAS_DIR } } },
    extension: {
      ...grants,
      async beforeCommit(_trx, ctx, state) {
        checkRevokesTouched(ctx, state);
      },
    },
    revoke,
    requireStored,
    useDb(d) {
      db = d;
    },
  };
}
