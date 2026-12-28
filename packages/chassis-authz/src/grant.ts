import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createChassisLogger } from "@outer-pale/chassis-core";
import type { Outbound, ServiceTokens } from "@outer-pale/chassis-core";
import type { ChangeResult, TxExtension } from "@outer-pale/chassis-db";
import { NotAResultOfThisTransactionError, envelopeFromContext } from "@outer-pale/chassis-events";
import type { EventsTrxExtras } from "@outer-pale/chassis-events";
import { INTERNAL_TOKEN_HEADER } from "@outer-pale/chassis-http";

/**
 * The folder of the wire schemas chassis-authz sends to `permissions` (D-16): `permissions.grant.v1/<rev>.json`, the
 * command `trx.grant` writes, and `bodies/grants.v1.json`, the body of `POST /v1/grants`. It is the `schemasDir` of the
 * `permissions` command target in `authz().eventsOptions`; Setpiece's `contracts/permissions` carries the same files.
 */
export const PERMISSIONS_SCHEMAS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "schemas");

/** The grant command's type, on `cmd.permissions` (D-17). One-way once a record carries it. */
export const GRANT_COMMAND = "permissions.grant.v1";

/** The stable code of the one log line written when the direct grant after commit fails (the outbox command still carries it). */
export const GRANT_DIRECT_FAILED = "chassis.authz.grant_direct_failed";

/** Longest the request waits for the direct grant after commit, before the remaining budget caps it (D-13; Claude's pick). */
export const GRANT_WAIT_MS = 2_000;

/** Kept back from the remaining budget for the request's own reply (as the outbound client does). */
const MARGIN_MS = 50;

/** The payload of `permissions.grant.v1` and the body of `POST /v1/grants` (less `onBehalfOf`). */
export interface GrantBody {
  /** `<type>:<id>` of the aggregate the transaction created or changed. */
  readonly object: string;
  readonly relation: string;
  /** `<type>:<id>`, for example `user:<person id>`. */
  readonly user: string;
  /** The aggregate's version when `trx.grant` ran: 1 on create. */
  readonly version: number;
  /** Who the grant is made for: the transaction's actor (`ce_authtype`, `ce_authid`). Never in the service token. */
  readonly actor: { readonly type: string; readonly id: string };
}

export interface GrantOptions {
  /** A relation declared on the aggregate's type in `authz({ relations })`, for example `owner`. */
  readonly relation: string;
  /** `<type>:<id>`. Defaults to `user:<actor id>` when the actor is a person. */
  readonly user?: string;
}

/** What `authz().extension` adds to every transaction. */
export interface GrantTrxExtras {
  /**
   * Grant `relation` on the aggregate behind `result` (made by `trx.create` or `trx.change` in this transaction). Always
   * writes a `permissions.grant.v1` command on `cmd.permissions` in this transaction, carrying the object, relation,
   * user, the aggregate's version at the time of the call and the actor; after commit it also calls `POST /v1/grants`
   * directly with a service-context token, waits at most 2 s (capped by the request's budget) and never fails the
   * request when that call fails: the command applies the grant later (D-13; S2 E-5).
   *
   * Pitfall 4: on a route that grants or revokes, publish one event per change. A second event moves the row on a
   * version, and a grant made before it records the older version.
   */
  grant(result: ChangeResult, options: GrantOptions): Promise<void>;
}

/** The part of a logger the direct grant uses: pino's `(fields, message)`, as a `ChassisLogger` has it. */
export interface GrantLogger {
  warn(fields: Record<string, unknown>, message: string): void;
}

/** OpenFGA types by aggregate type, for the aggregates whose type is not `<service>_<aggregate>`. */
export type AggregateTypes = Readonly<Record<string, string>>;

/** The OpenFGA type of the service's aggregate: the one `types` names, else `<service>_<aggregate>` in underscore form (D-20). */
export function objectType(service: string, aggregate: string, types?: AggregateTypes): string {
  const named = types !== undefined && Object.hasOwn(types, aggregate) ? types[aggregate] : undefined;
  return named ?? `${service.replaceAll("-", "_")}_${aggregate.replaceAll("-", "_")}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Milliseconds the request has left: its deadline, else its edge budget, else unbounded. */
function remainingMs(ctx: object, now: () => number): number {
  const bag = ctx as Record<symbol, unknown> & { budgetMs?: unknown };
  const deadline = bag[Symbol.for("chassis.deadline")];
  if (typeof deadline === "number") return deadline - now();
  return typeof bag.budgetMs === "number" ? bag.budgetMs : Number.POSITIVE_INFINITY;
}

export interface DirectGrantDeps {
  readonly outbound: Outbound;
  readonly tokens: ServiceTokens;
  readonly logger: GrantLogger;
  readonly now?: () => number;
}

/** The receiver's rule for `x-chassis-correlation-id` (chassis-http verify.ts). A record from outside the chassis may carry another. */
const CORRELATION = /^[A-Za-z0-9._-]{1,128}$/;
const sendable = (id: string): string | undefined => (CORRELATION.test(id) ? id : undefined);

/**
 * The direct `POST /v1/grants` after commit. Waits at most `min(2 s, remaining budget - 50 ms)`; every failure (no
 * budget, token refused, breaker open, non-2xx, timeout) is caught and logged once with {@link GRANT_DIRECT_FAILED}, the
 * target and a reason, never the token. Resolves in every case (RESEARCH Pitfall 3).
 */
export async function directGrant(deps: DirectGrantDeps, ctx: object, body: GrantBody, correlationId?: string): Promise<void> {
  const now = deps.now ?? Date.now;
  const fail = (reason: string): void => {
    deps.logger.warn({ code: GRANT_DIRECT_FAILED, target: "permissions", reason, object: body.object, relation: body.relation }, "direct grant failed; the cmd.permissions command carries it");
  };
  const waitMs = Math.min(GRANT_WAIT_MS, remainingMs(ctx, now) - MARGIN_MS);
  if (!(waitMs > 0)) {
    fail("no budget");
    return;
  }
  const tenant = (ctx as { caller?: { tenant?: unknown } }).caller?.tenant;
  if (typeof tenant !== "string" || tenant === "") {
    fail("no tenant");
    return;
  }
  const started = now();
  const call = (async (): Promise<string | undefined> => {
    const token = await deps.tokens.get("permissions", tenant);
    const onBehalfOf = body.actor.type === "app_user" && UUID.test(body.actor.id) ? { onBehalfOf: body.actor.id } : {};
    const res = await deps.outbound.request("permissions", {
      method: "POST",
      path: "/v1/grants",
      headers: {
        [INTERNAL_TOKEN_HEADER]: token,
        "content-type": "application/json",
        accept: "application/json",
        // The grant's own correlation id, so permissions' record of it names the same operation (ADR 0017).
        ...(correlationId === undefined ? {} : { "x-chassis-correlation-id": correlationId }),
      },
      body: JSON.stringify({ ...body, ...onBehalfOf }),
      remainingMs: waitMs - (now() - started) + MARGIN_MS,
    });
    return res.status >= 200 && res.status < 300 ? undefined : `status ${res.status}`;
  })().catch((error: unknown) => {
    // An error's name and HTTP status only: messages may carry upstream text, and nothing here may carry the token.
    const status = (error as { status?: unknown }).status;
    return typeof status === "number" ? `status ${status}` : error instanceof Error ? error.name : "error";
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve("timeout"), waitMs);
  });
  const reason = await Promise.race([call, timeout]);
  clearTimeout(timer);
  if (reason !== undefined) fail(reason);
}

export interface GrantExtensionOptions {
  readonly service: string;
  readonly types?: AggregateTypes;
  /** Every relation the service declared, as `type#relation`. A grant on any other is a programming error. */
  readonly declared: ReadonlySet<string>;
  readonly outbound: Outbound;
  readonly tokens: ServiceTokens | undefined;
  readonly logger: GrantLogger | undefined;
  /** Called on the transaction's context when a grant is written, so later checks read at higher consistency (D-10). */
  readonly markWrite: (ctx: object) => void;
  readonly now?: () => number;
}

/** The `db.tx` extension that adds `trx.grant`. Pass it to `createDb({ extensions })` with the events extension. */
export function grantExtension(options: GrantExtensionOptions): TxExtension {
  let logger = options.logger;
  const log = (): GrantLogger => (logger ??= createChassisLogger({ service: options.service }));
  return {
    name: "authz",
    attach(trx, ctx, state) {
      const grant = async (result: ChangeResult, grantOptions: GrantOptions): Promise<void> => {
        const entry = state.resultOf(result);
        if (entry === undefined) throw new NotAResultOfThisTransactionError();
        if (entry.op === "delete") throw new Error(`trx.grant: ${entry.aggregate} ${entry.id} was deleted in this transaction`);
        const type = objectType(options.service, entry.aggregate, options.types);
        if (!options.declared.has(`${type}#${grantOptions.relation}`)) {
          throw new Error(`trx.grant: relation "${grantOptions.relation}" on type "${type}" is not declared in authz({ relations })`);
        }
        if (options.tokens === undefined) throw new Error(`${options.service}: trx.grant needs authz({ tokens }) for the direct call to permissions`);
        // The row's version now: the last result for this aggregate and id (a second event may have moved it on).
        const latest = state.results.filter((r) => r.aggregate === entry.aggregate && r.id === entry.id).at(-1) ?? entry;
        const columns = envelopeFromContext(ctx, options.service);
        const actor = { type: columns.ce_authtype, id: columns.ce_authid };
        let user = grantOptions.user;
        if (user === undefined) {
          if (actor.type !== "app_user") throw new Error(`trx.grant: no user given and the actor is not a person (${actor.type})`);
          user = `user:${actor.id}`;
        }
        const body: GrantBody = { object: `${type}:${entry.id}`, relation: grantOptions.relation, user, version: latest.version, actor };
        const command = (trx as unknown as Partial<EventsTrxExtras>).command;
        if (typeof command !== "function") throw new Error("trx.grant: the database has no events extension; pass events(...).extension to createDb");
        await command.call(trx, "permissions", GRANT_COMMAND, entry.id, body);
        options.markWrite(ctx);
        const tokens = options.tokens;
        (trx as unknown as { afterCommit(f: () => Promise<void>): void }).afterCommit(() =>
          directGrant({ outbound: options.outbound, tokens, logger: log(), ...(options.now === undefined ? {} : { now: options.now }) }, ctx, body, sendable(columns.ce_correlationid)),
        );
      };
      return { grant };
    },
  };
}
