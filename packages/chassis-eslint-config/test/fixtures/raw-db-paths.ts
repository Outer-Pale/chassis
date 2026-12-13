declare const db: { pool: { query(sql: string): Promise<unknown> }; session(fn: (c: unknown) => unknown): unknown };
declare const sql: (s: TemplateStringsArray, ...v: unknown[]) => unknown;
export async function raw(tenant: string) {
  await db.pool.query("select 1");
  return sql`select set_config('chassis.tenant_id', ${tenant}, false)`;
}
