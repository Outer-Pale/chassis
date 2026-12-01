import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runner } from "node-pg-migrate";
import pg from "pg";
import Value from "typebox/value";
import { DB_PASSWORD_SECRET, DbSettings, dbName } from "../settings.js";
import { sqlStrategies } from "./sql-loader.js";

/** The two tracking tables: the chassis track, then the service track. */
const TRACKS = [
  { track: "chassis", table: "chassis_migrations" },
  { track: "service", table: "pgmigrations" },
] as const;

/** The migration history in the database and the files disagree: an earlier file was never run. Nothing was changed by that track. */
export class MigrationDivergedError extends Error {
  readonly track: "chassis" | "service";
  constructor(track: "chassis" | "service", cause: Error) {
    super(`${track} migrations diverged: ${cause.message}`, { cause });
    this.name = "MigrationDivergedError";
    this.track = track;
  }
}

/** Inputs for {@link migrate}. */
export interface MigrateOptions {
  /** The service name; the database is `dbName(service)` and the role `<db>_owner`. */
  service: string;
  settings: DbSettings;
  /** The `<db>_owner` password, from the `db-password` secret. */
  password: string;
  /** The service's root; its files are in `<serviceDir>/migrations`. */
  serviceDir: string;
  /** The chassis track's files. Defaults to the ones shipped in this package. */
  chassisDir?: string;
}

/** What {@link migrate} applied, by track, as file names without the extension. */
export interface MigrateResult {
  applied: { chassis: string[]; service: string[] };
}

const defaultChassisDir = fileURLToPath(new URL("../../migrations", import.meta.url));

/**
 * Apply the chassis track, then the service track, as `<db>_owner`; then take insert, update, delete and truncate
 * on both tracking tables away from `<db>_app`. A database ahead of the code changes nothing and succeeds;
 * a diverged history throws {@link MigrationDivergedError}; a database behind gets the missing files.
 */
export async function migrate(opts: MigrateOptions): Promise<MigrateResult> {
  const db = dbName(opts.service);
  const client = new pg.Client({
    host: opts.settings.host,
    port: opts.settings.port,
    database: db,
    user: `${db}_owner`,
    password: opts.password,
    application_name: `${opts.service}-migrate`,
    connectionTimeoutMillis: opts.settings.connectTimeoutMs,
  });
  await client.connect();
  try {
    const applied: MigrateResult["applied"] = { chassis: [], service: [] };
    const dirs = { chassis: opts.chassisDir ?? defaultChassisDir, service: join(opts.serviceDir, "migrations") };
    for (const { track, table } of TRACKS) {
      try {
        const done = await runner({
          dbClient: client,
          migrationsTable: table,
          dir: dirs[track],
          direction: "up",
          singleTransaction: false, // the runner does not apply its documented default of true
          checkOrder: true,
          advisoryLockMode: "wait",
          migrationLoaderStrategies: sqlStrategies,
        });
        applied[track] = done.map((m) => m.name);
      } catch (e) {
        const err = e as Error;
        if (/Not run migration .* is preceding already run migration/.test(err.message)) throw new MigrationDivergedError(track, err);
        throw new Error(`${track} migrations failed: ${err.message}`, { cause: err });
      }
    }
    for (const { table } of TRACKS) {
      const r = await client.query(
        `select to_regclass($1) is not null as present,
                format('revoke insert, update, delete, truncate on public.%I from %I', $2::text, $3::text) as stmt`,
        [`public.${table}`, table, `${db}_app`],
      );
      const row = r.rows[0] as { present: boolean; stmt: string };
      if (row.present) await client.query(row.stmt);
    }
    return { applied };
  } finally {
    await client.end();
  }
}

/** Inputs for {@link migrateOptionsFromEnv}. */
export interface MigrateEnvOptions {
  service: string;
  serviceDir: string;
  /** Defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Defaults to `/run/secrets/chassis`. */
  secretsRoot?: string;
}

/** Build {@link MigrateOptions} from `DB__*` variables and the `db-password` secret file, as a migrate container has them. */
export function migrateOptionsFromEnv(opts: MigrateEnvOptions): MigrateOptions {
  const env = opts.env ?? process.env;
  const raw: Record<string, unknown> = {};
  for (const key of Object.keys(DbSettings.properties)) {
    const v = env[`DB__${key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase()}`];
    if (v !== undefined) raw[key] = Value.Convert(DbSettings.properties[key as keyof typeof DbSettings.properties], v);
  }
  const settings = Value.Default(DbSettings, raw);
  const errors = [...Value.Errors(DbSettings, settings)].map((e) => `db${e.instancePath}: ${e.message}`);
  if (errors.length > 0) throw new Error(`invalid database settings:\n${errors.join("\n")}`);
  const file = join(opts.secretsRoot ?? "/run/secrets/chassis", DB_PASSWORD_SECRET);
  let password: string;
  try {
    password = readFileSync(file, "utf8");
  } catch {
    throw new Error(`secret ${DB_PASSWORD_SECRET}: cannot read ${file}`);
  }
  return { service: opts.service, serviceDir: opts.serviceDir, settings: settings as DbSettings, password };
}
