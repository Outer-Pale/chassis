import { sql } from "kysely";
import type { Kysely, Transaction } from "kysely";
import type { Aggregate } from "./aggregate.js";
import { newChangeState, runChange, runCreate, runDelete } from "./change.js";
import type { ChangeOptions, ChangeResult, DeleteResult } from "./change.js";
import { txStateView } from "./extensions.js";
import type { TxExtension } from "./extensions.js";

/** What `db.tx` adds to the Kysely transaction: versioned changes and after-commit work. */
export interface TrxExtras {
  /** Insert one row for the current tenant at version 1 and return `{ version: 1, row }`. `version` and `tenant_id` cannot be set; `id` may be. */
  create(agg: Aggregate, row: Record<string, unknown>, options?: ChangeOptions): Promise<ChangeResult>;
  /** Set columns on one row at version `version` and move it to `version + 1`, in one statement. 412 on a stale version, 404 on no such row. */
  change(
    agg: Aggregate,
    id: string,
    version: number,
    fn: () => Record<string, unknown> | Promise<Record<string, unknown>>,
    options?: ChangeOptions,
  ): Promise<ChangeResult>;
  /** Delete one row at version `version`. A delete is a change: the result reports `version + 1`. */
  delete(agg: Aggregate, id: string, version: number, options?: ChangeOptions): Promise<DeleteResult>;
  /** Run `fn` after this transaction commits and before `db.tx` resolves. Never runs on rollback. */
  afterCommit(fn: () => void | Promise<void>): void;
}

/** The transaction handle `db.tx` passes to its callback. */
export type Trx<DB = unknown> = Transaction<DB> & TrxExtras;

/**
 * What `db.tx` reads from the request, structurally (this package does not import chassis-http): the verified
 * caller's tenant and, under `Symbol.for("chassis.deadline")`, the absolute deadline in epoch milliseconds.
 */
export interface TxContext {
  readonly caller?: { readonly tenant?: string | undefined } | undefined;
}

/** Thrown before any connection is taken when the context has no tenant. */
export class NoTenantError extends Error {
  constructor() {
    super("db.tx needs a verified tenant on ctx.caller.tenant");
    this.name = "NoTenantError";
  }
}

/** Thrown when a request that carries an idempotency key opens a second transaction: one `db.tx` per idempotent request. */
export class SecondTransactionError extends Error {
  constructor() {
    super("an idempotent request may open only one db.tx; put all its work in one transaction");
    this.name = "SecondTransactionError";
  }
}

export type TxFn<DB = unknown> = <T>(ctx: TxContext, fn: (trx: Trx<DB>) => Promise<T>) => Promise<T>;

const DEADLINE = Symbol.for("chassis.deadline");
const HOOKS = Symbol.for("chassis.tx.hooks");

/**
 * What chassis-http puts on the request under `Symbol.for("chassis.tx.hooks")` (D-04): `before` runs first in the
 * transaction (it claims the idempotency key), `after` runs in the transaction, before the commit. `used` is set by
 * `db.tx` so a second transaction on the same request is refused.
 */
interface TxHooks {
  used?: boolean;
  before?: (trx: unknown) => void | Promise<void>;
  after?: (trx: unknown, result: unknown) => void | Promise<void>;
}

const CORE_METHODS = ["create", "change", "delete", "afterCommit"];

/** Add each extension's methods to `handle`, refusing a name that is already taken and saying who took it. */
function attachExtensions(handle: object, extensions: readonly TxExtension[], make: (ext: TxExtension) => Record<string, unknown>): void {
  const owners = new Map<string, string>(CORE_METHODS.map((m) => [m, "chassis-db"]));
  for (const ext of extensions) {
    for (const [name, method] of Object.entries(make(ext))) {
      const owner = owners.get(name) ?? (name in handle ? "the Kysely transaction" : undefined);
      if (owner !== undefined) throw new Error(`extension ${ext.name} cannot add trx.${name}: it already belongs to ${owner}`);
      owners.set(name, ext.name);
      (handle as Record<string, unknown>)[name] = method;
    }
  }
}

export function makeTx<DB>(kysely: Kysely<DB>, defaultTimeoutMs: number, extensions: readonly TxExtension[] = []): TxFn<DB> {
  return async (ctx, fn) => {
    const tenant = ctx.caller?.tenant;
    if (typeof tenant !== "string" || tenant === "") throw new NoTenantError();
    const deadline = (ctx as Record<symbol, unknown>)[DEADLINE];
    const remaining = typeof deadline === "number" ? Math.max(1, Math.floor(deadline - Date.now())) : defaultTimeoutMs;
    const hooks = (ctx as Record<symbol, unknown>)[HOOKS] as TxHooks | undefined;
    if (hooks !== undefined) {
      if (hooks.used === true) throw new SecondTransactionError();
      hooks.used = true;
    }
    const after: (() => void | Promise<void>)[] = [];
    const result = await kysely.transaction().execute(async (trx) => {
      // Both settings are transaction-local (is_local = true) and both values are bound parameters.
      await sql`select set_config('chassis.tenant_id', ${tenant}, true), set_config('statement_timeout', ${String(remaining)}, true)`.execute(trx);
      const state = newChangeState();
      const view = txStateView(state);
      // Methods are attached to the Kysely transaction, which stays the object the caller queries with.
      const extras: TrxExtras = {
        create: (agg, row, options) => runCreate(trx as Kysely<any>, state, agg, row, options),
        change: (agg, id, version, f, options) => runChange(trx as Kysely<any>, state, agg, id, version, f, options),
        delete: (agg, id, version, options) => runDelete(trx as Kysely<any>, state, agg, id, version, options),
        afterCommit: (f) => {
          after.push(f);
        },
      };
      const handle = Object.assign(trx, extras) as Trx<DB>;
      attachExtensions(handle, extensions, (ext) => ext.attach(trx as Kysely<any>, ctx, view));
      // The key row goes in first, so a running twin is met before the handler does any work.
      if (typeof hooks?.before === "function") await hooks.before(handle);
      const value = await fn(handle);
      // The request's own hook (chassis-http's idempotency store) writes in this transaction; a throw rolls it back.
      if (typeof hooks?.after === "function") await hooks.after(handle, value);
      // Extensions check last, inside the transaction: a throw here rolls everything back (A-6).
      for (const ext of extensions) await ext.beforeCommit?.(trx as Kysely<any>, ctx, view);
      return value;
    });
    // The transaction has committed here; a rollback threw above and never reaches this loop.
    for (const f of after) await f();
    return result;
  };
}
