import { sql } from "kysely";
import type { Db } from "@outer-pale/chassis-db";

/** Where a record sits: the key of its `chassis_delivery` row. */
export interface RecordPosition {
  readonly subscriber: string;
  readonly topic: string;
  readonly partition: number;
  readonly offset: bigint;
}

/**
 * Step 1 (design checkpoint 4.2): count this delivery in its own transaction and commit it before anything else, so
 * the count survives a handler that rolls back or a process that dies. Returns the delivery count (1 on the first).
 */
export async function countDelivery(db: Db, tenant: string, at: RecordPosition): Promise<number> {
  return db.tx({ caller: { tenant } }, async (trx) => {
    const r = await sql<{ deliveries: number }>`
      insert into chassis_delivery (subscriber, topic, kafka_partition, kafka_offset, deliveries)
      values (${at.subscriber}, ${at.topic}, ${at.partition}, ${at.offset.toString()}, 1)
      on conflict (subscriber, topic, kafka_partition, kafka_offset)
      do update set deliveries = chassis_delivery.deliveries + 1
      returning deliveries`.execute(trx);
    return Number(r.rows[0]?.deliveries ?? 1);
  });
}
