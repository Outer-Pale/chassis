declare const db: { pool: unknown };
export async function more(tenant: string) {
  const { pool } = db;
  const sub = await import("pg/lib/client.js");
  const tpl = await import(`kafkajs`);
  const q = `SELECT SET_CONFIG('chassis.tenant_id', ${tenant}, true)`;
  return [pool, sub, tpl, q];
}
