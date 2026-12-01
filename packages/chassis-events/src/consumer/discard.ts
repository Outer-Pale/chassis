import type { Db, Trx, TxContext } from "@outer-pale/chassis-db";
import { SYSTEM_CONTEXT } from "@outer-pale/chassis-db";
import { DISCARD_ACTION } from "../audit-types.js";
import { keyLock } from "./lock.js";
import { envelopeOfParked, readParkedHead } from "./redrive.js";
import { deleteParked, headIn, samePosition } from "./retry.js";

export interface DiscardOptions {
  /** A Db created with the service's `events(...)` extension: the audit record is written with `trx.audit`. */
  // D-25: any table type, so a service passes its typed Db<DB> with no cast.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly db: Db<any>;
  /** The service name; the audit record's actor is the service itself (`svc:<service>`). */
  readonly service: string;
  readonly subscriber: string;
  readonly key: string;
  /** Why the record is discarded, kept in the audit record. */
  readonly reason?: string;
}

/** The record that was discarded. */
export interface Discarded {
  readonly topic: string;
  readonly partition: number;
  readonly offset: bigint;
  readonly ceId: string;
}

type Auditing = Trx & { audit?(action: string, major: number, payload: unknown): Promise<void> };

/**
 * Removes the first parked record of a key, the one that can never succeed (P-11, D-26), and writes
 * `<service>.audit.discard.v1` in the same transaction: either both happen or neither. Returns undefined when nothing
 * is parked for the key. The records behind it stay parked; redrive them next. A CLI only: no route calls this.
 */
export async function discard(options: DiscardOptions): Promise<Discarded | undefined> {
  const { subscriber, key } = options;
  const db: Db = options.db;
  for (;;) {
    const head = await readParkedHead(db, subscriber, key);
    if (head === undefined) return undefined;
    const envelope = envelopeOfParked(head);
    const ctx = Object.assign({ caller: { tenant: envelope.tenantid } } as TxContext, { [SYSTEM_CONTEXT]: { service: options.service } });
    const done = await db.tx(ctx, async (trx): Promise<boolean> => {
      const t = trx as Auditing;
      if (typeof t.audit !== "function") throw new Error("discard needs a Db with an events extension that adds trx.audit");
      await keyLock(trx, subscriber, key);
      const current = await headIn(trx, subscriber, key);
      if (current === undefined || !samePosition(current, head)) return false;
      await deleteParked(trx, subscriber, key, head);
      await t.audit(DISCARD_ACTION, 1, {
        subscriber,
        partitionKey: key,
        topic: head.topic,
        kafkaPartition: head.partition,
        kafkaOffset: Number(head.offset),
        ceId: envelope.id,
        ...(options.reason === undefined ? {} : { reason: options.reason }),
      });
      return true;
    });
    if (done) return { topic: head.topic, partition: head.partition, offset: head.offset, ceId: envelope.id };
  }
}
