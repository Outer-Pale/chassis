import { sql } from "kysely";
import type { Kysely, Transaction } from "kysely";

/** The transaction handle `db.tx` passes to its callback. */
export type Trx<DB = unknown> = Transaction<DB>;

/**
 * What `db.tx` reads from the request, structurally (this package does not import chassis-http): the verified
 * caller's tenant and, under `Symbol.for("chassis.deadline")`, the absolute deadline in epoch milliseconds.
 */
export interface TxContext {
  readonly caller?: { readonly tenant?: string | undefined } | undefined;
  readonly [key: symbol]: unknown;
}

/** Thrown before any connection is taken when the context has no tenant. */
export class NoTenantError extends Error {
  constructor() {
    super("db.tx needs a verified tenant on ctx.caller.tenant");
    this.name = "NoTenantError";
  }
}

export type TxFn<DB = unknown> = <T>(ctx: TxContext, fn: (trx: Trx<DB>) => Promise<T>) => Promise<T>;

const DEADLINE = Symbol.for("chassis.deadline");

export function makeTx<DB>(kysely: Kysely<DB>, defaultTimeoutMs: number): TxFn<DB> {
  return async (ctx, fn) => {
    const tenant = ctx.caller?.tenant;
    if (typeof tenant !== "string" || tenant === "") throw new NoTenantError();
    const deadline = ctx[DEADLINE];
    const remaining = typeof deadline === "number" ? Math.max(1, Math.floor(deadline - Date.now())) : defaultTimeoutMs;
    return kysely.transaction().execute(async (trx) => {
      // Both settings are transaction-local (is_local = true) and both values are bound parameters.
      await sql`select set_config('chassis.tenant_id', ${tenant}, true), set_config('statement_timeout', ${String(remaining)}, true)`.execute(trx);
      return fn(trx);
    });
  };
}
