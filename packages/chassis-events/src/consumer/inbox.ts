import { sql } from "kysely";
import type { Trx } from "@outer-pale/chassis-db";
import type { RecordPosition } from "./delivery.js";

/** Step 3: has this subscriber already handled (source, id)? Read inside the handling transaction. */
export async function alreadyHandled(trx: Trx, subscriber: string, source: string, id: string): Promise<boolean> {
  const r = await sql`select 1 from chassis_inbox where subscriber = ${subscriber} and source = ${source} and id = ${id}`.execute(trx);
  return r.rows.length > 0;
}

/** Step 4, written in the handler's transaction: the inbox row (inbox rows are never deleted, C0012 N-2). */
export async function recordHandled(trx: Trx, subscriber: string, source: string, id: string): Promise<void> {
  await sql`insert into chassis_inbox (subscriber, source, id) values (${subscriber}, ${source}, ${id}) on conflict do nothing`.execute(trx);
}

/** The delivery row goes in the same transaction as the inbox row, so a handled record leaves no count behind. */
export async function clearDelivery(trx: Trx, at: RecordPosition): Promise<void> {
  await sql`delete from chassis_delivery where subscriber = ${at.subscriber} and topic = ${at.topic} and kafka_partition = ${at.partition} and kafka_offset = ${at.offset.toString()}`.execute(trx);
}
