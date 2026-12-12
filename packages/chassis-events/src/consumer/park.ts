import { sql } from "kysely";
import type { Db, Trx } from "@outer-pale/chassis-db";
import type { Envelope } from "../envelope.js";
import { clearDelivery, alreadyHandled } from "./inbox.js";
import type { RecordPosition } from "./delivery.js";
import { keyLock } from "./lock.js";
import { messageContext } from "./message-context.js";
import type { RawRecord } from "./loop.js";

/** After this many deliveries of one record with no outcome, it is parked without running the handler (P-8). */
export const PARK_AT_DELIVERY = 3;

/**
 * `last_error` as Postgres text can hold it: NUL removed (text cannot store it, and the insert would fail for ever on the
 * record's own message, holding the partition; skeleton review 03-11), and at most 1000 characters.
 */
export const errorText = (text: string): string => text.replaceAll("\u0000", "").slice(0, 1000);

/** The start of `last_error` for a command type with no handler: the start-up retry (P-11) finds such keys by it. */
export const UNKNOWN_COMMAND_ERROR = "no handler for command type";

/** The partition key of a record: its Kafka key, or `ce_subject` when the record has none. */
export function partitionKeyOf(record: RawRecord, envelope: Envelope): string {
  return record.key?.toString("utf8") ?? envelope.subject;
}

/** Does this subscriber hold a parked record of this key? Read under {@link keyLock}. */
export async function isParked(trx: Trx, subscriber: string, partitionKey: string): Promise<boolean> {
  const r = await sql`select 1 from chassis_parked where subscriber = ${subscriber} and partition_key = ${partitionKey} limit 1`.execute(trx);
  return r.rows.length > 0;
}

/** Why a record is parked; `behind` is the only reason that is not a first park (no report for it). */
export type ParkReason = "handler-failed" | "third-delivery" | "unknown-command" | "schema-invalid" | "behind";

/** What is stored for a parked record: enough to redrive it (04-19) and to see why it stopped. */
export interface ParkedRecord {
  readonly record: RawRecord;
  readonly envelope: Envelope;
  readonly at: RecordPosition;
  readonly partitionKey: string;
  readonly deliveries: number;
  readonly lastError: string;
}

function bodyOf(record: RawRecord): unknown {
  if (record.value === undefined || record.value.length === 0) return null;
  const text = record.value.toString("utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Not JSON: keep the raw text as a JSON string so the row still holds the whole record.
    return text;
  }
}

/**
 * Writes the parked row and deletes the delivery row, in the caller's transaction. `on conflict do nothing`: a record
 * redelivered after a crash between its park and its offset commit parks again as a no-op. No inbox row is written
 * (a parked record must not look handled, R2-D8).
 */
export async function writeParked(trx: Trx, p: ParkedRecord): Promise<void> {
  const headers: Record<string, string> = {};
  for (const [name, value] of p.record.headers) if (value != null) headers[name.toString("utf8")] = value.toString("utf8");
  await sql`
    insert into chassis_parked (subscriber, partition_key, topic, kafka_partition, kafka_offset, headers, body, attempts, last_error)
    values (${p.at.subscriber}, ${p.partitionKey}, ${p.at.topic}, ${p.at.partition}, ${p.at.offset.toString()},
            ${JSON.stringify(headers)}::jsonb, ${JSON.stringify(bodyOf(p.record))}::jsonb, ${p.deliveries}, ${errorText(p.lastError)})
    on conflict do nothing`.execute(trx);
  await clearDelivery(trx, p.at);
}

/**
 * Parks a record in a fresh transaction (step 4, after the handler's transaction rolled back). Under the key lock it
 * first checks the inbox: a record that was in fact handled (a commit whose acknowledgement was lost) is not parked.
 * Returns whether the record was parked. Throws when the database refuses; the caller holds the record and retries.
 */
export async function parkInFreshTx(db: Db, p: ParkedRecord): Promise<boolean> {
  return db.tx(messageContext(p.envelope), async (trx) => {
    await keyLock(trx, p.at.subscriber, p.partitionKey);
    if (await alreadyHandled(trx, p.at.subscriber, p.envelope.source, p.envelope.id)) {
      await clearDelivery(trx, p.at);
      return false;
    }
    await writeParked(trx, p);
    return true;
  });
}
