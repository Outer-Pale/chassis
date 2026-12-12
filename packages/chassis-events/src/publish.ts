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
 * The largest payload an outbox row may carry, as JSON text: 600,000 bytes. Postgres writes the jsonb back with a space
 * after each `,` and `:` (up to half as long again), and Kafka refuses a record over 1,048,576 bytes with its headers;
 * one refused record fails the connector task for good (skeleton review 03-08, ADR 0025 open item S16). The margin does
 * not cover numbers in exponent form, which jsonb writes out in full (`1e+300` becomes 301 digits).
 */
export const MAX_PAYLOAD_BYTES = 600_000;

/** A payload over {@link MAX_PAYLOAD_BYTES}: refused at write, so the transaction rolls back and the connector never meets it. */
export class PayloadTooLargeError extends Error {
  readonly type: string;
  readonly bytes: number;
  constructor(type: string, bytes: number) {
    super(`the ${type} payload is ${bytes} bytes as JSON; an outbox row holds at most ${MAX_PAYLOAD_BYTES}`);
    this.name = "PayloadTooLargeError";
    this.type = type;
    this.bytes = bytes;
  }
}

/**
 * Insert one row into `chassis_outbox` in the caller's transaction. `ce_specversion` is left to the column default
 * and the row id to `uuidv7()`, so the ids sort by time. Internal: no public API takes an outbox row.
 */
export async function insertOutbox(trx: Kysely<any>, row: OutboxRow): Promise<void> {
  const payload = JSON.stringify(row.payload);
  const bytes = Buffer.byteLength(payload, "utf8");
  if (bytes > MAX_PAYLOAD_BYTES) throw new PayloadTooLargeError(row.type, bytes);
  await trx
    .insertInto("chassis_outbox")
    .values({ ...row, id: sql`uuidv7()`, payload })
    .execute();
}
