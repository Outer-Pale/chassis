import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReadinessCheck } from "@outer-pale/chassis-core";
import type pg from "pg";

const defaultChassisDir = fileURLToPath(new URL("../migrations", import.meta.url));

/** Where {@link databaseReady} finds the migration files shipped in the image. */
export interface DatabaseReadyOptions {
  /** The service's root; its files are in `<serviceDir>/migrations`. */
  serviceDir: string;
  /** The chassis track's files. Defaults to the ones shipped in this package. */
  chassisDir?: string;
}

/** The migration names (file names without `.sql`) in a directory. */
function names(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .map((f) => f.slice(0, -4));
}

/**
 * A readiness check for `db`: the database answers and both tracking tables hold every migration file shipped
 * with the code. The names are listed once, now; each call reads the tables as `<db>_app` with a short
 * `statement_timeout`. A missing table counts as behind, a table ahead of the files is fine, and nothing is written.
 */
export function databaseReady(db: { readonly pool: pg.Pool }, opts: DatabaseReadyOptions): ReadinessCheck {
  const expected = [
    { table: "chassis_migrations", names: names(opts.chassisDir ?? defaultChassisDir) },
    { table: "pgmigrations", names: names(join(opts.serviceDir, "migrations")) },
  ] as const;
  let running: Promise<true | string> | undefined;
  const once = async (): Promise<true | string> => {
    const client = await db.pool.connect();
    try {
      await client.query("begin read only");
      await client.query("set local statement_timeout = 500");
      for (const { table, names: wanted } of expected) {
        let have: Set<string>;
        try {
          const r = await client.query<{ name: string }>(`select name from ${table}`);
          have = new Set(r.rows.map((row) => row.name));
        } catch (e) {
          if ((e as { code?: string }).code === "42P01") return `${table} missing`;
          throw e;
        }
        if (wanted.some((n) => !have.has(n))) return `${table} behind`;
      }
      return true;
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
    }
  };
  // A stuck database must not pile up one pooled connection per /readyz call: calls share the run in progress.
  return () => {
    running ??= once().finally(() => {
      running = undefined;
    });
    return running;
  };
}
