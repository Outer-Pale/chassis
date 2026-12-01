import { sql } from "kysely";
import type { Trx } from "@outer-pale/chassis-db";

/**
 * The per-key lock of design checkpoint 4.2 (step 2): taken for the rest of the transaction, so that parking a record
 * and appending a later record of the same key behind it never interleave. Keyed by subscriber and partition key,
 * hashed by Postgres; both parts are bound parameters.
 */
export async function keyLock(trx: Trx, subscriber: string, partitionKey: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtext(${subscriber} || ':' || ${partitionKey}))`.execute(trx);
}
