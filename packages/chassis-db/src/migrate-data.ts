import type { Aggregate } from "./aggregate.js";
import type { ChangeResult } from "./change.js";
import type { Trx, TxContext, TxFn } from "./tx.js";

/** The context key under which `migrateData` marks its transactions as the service's own (D-11). */
export const SYSTEM_CONTEXT = Symbol.for("chassis.system");

/** A row `migrateData` selects: its id and current version are enough to change it. */
export type MigrateRow = Record<string, unknown> & { readonly id: string; readonly version: number | string };

/** Inputs for {@link migrateData}. */
export interface MigrateDataOptions {
  readonly db: { readonly tx: TxFn };
  /** The service name; the system actor is `service_account` / `svc:<service>`. */
  readonly service: string;
  /** The tenants to visit, one transaction each. */
  readonly tenants: readonly string[];
  readonly aggregate: Aggregate;
  /** Pick the rows to change; runs under the tenant's row-level security. */
  select(trx: Trx): Promise<readonly MigrateRow[]>;
  /** The columns to set on one row. */
  change(row: MigrateRow): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** The event published for each changed row. */
  readonly event: { readonly type: string; payload(row: MigrateRow): unknown };
}

type Publishing = Trx & { publish?(result: ChangeResult, type: string, payload: unknown): Promise<unknown> };

/**
 * The data-migration helper (C0023 A-7): per tenant, in one `db.tx` with a system context, change each selected row
 * (version + 1) and publish its event. There is no runner CLI. The Db must have an extension that attaches `publish`.
 */
export async function migrateData(options: MigrateDataOptions): Promise<void> {
  const { db, service, aggregate, event } = options;
  for (const tenant of options.tenants) {
    const ctx = Object.assign({ caller: { tenant } } as TxContext, { [SYSTEM_CONTEXT]: { service } });
    await db.tx(ctx, async (trx) => {
      const t = trx as Publishing;
      if (typeof t.publish !== "function") throw new Error("migrateData needs a Db with an events extension that adds trx.publish");
      for (const row of await options.select(trx)) {
        const result = await trx.change(aggregate, row.id, Number(row.version), () => options.change(row), { reason: "data migration" });
        await t.publish(result, event.type, event.payload(row));
      }
    });
  }
}
