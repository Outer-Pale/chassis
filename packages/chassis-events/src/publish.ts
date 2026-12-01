import { sql } from "kysely";
import type { Kysely } from "kysely";
import type { ContextColumns } from "./context.js";

/** Everything one outbox row holds. The chassis computes all of it; `id` and `ce_time` come from the database. */
export interface OutboxRow extends ContextColumns {
  readonly kind: "event" | "command" | "audit";
  readonly topic: string;
  readonly aggregatetype: string | null;
  readonly aggregateid: string;
  readonly type: string;
  readonly payload: unknown;
  readonly ce_subject: string;
  readonly ce_dataschema: string;
  readonly ce_tenantid: string;
  readonly ce_aggregateversion: number | null;
}

/**
 * Insert one row into `chassis_outbox` in the caller's transaction. `ce_specversion` is left to the column default
 * and the row id to `uuidv7()`, so the ids sort by time. Internal: no public API takes an outbox row.
 */
export async function insertOutbox(trx: Kysely<any>, row: OutboxRow): Promise<void> {
  await trx
    .insertInto("chassis_outbox")
    .values({ ...row, id: sql`uuidv7()`, payload: JSON.stringify(row.payload) })
    .execute();
}
