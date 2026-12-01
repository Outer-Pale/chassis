import { db } from "@outer-pale/chassis-db";
import { sql } from "kysely";

export async function countRows(tenant: string): Promise<unknown> {
  return db.tx(tenant, async (trx: { execute(q: unknown): Promise<unknown> }) =>
    trx.execute(sql`select count(*) from example`),
  );
}
