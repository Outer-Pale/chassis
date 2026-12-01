import { Type } from "typebox";
import type { Static } from "typebox";

/** The secret file the database password is read from, under `/run/secrets/chassis/` (one path in a service and its migrate container). */
export const DB_PASSWORD_SECRET = "db-password";

/**
 * The `db` settings every database service has. Put it in the service's config schema as `db`; the loader
 * reads `DB__HOST`, `DB__PORT`, `DB__POOL_MAX` and the like from the environment. The password is a secret
 * file ({@link DB_PASSWORD_SECRET}), never a setting.
 */
export const DbSettings = Type.Object({
  host: Type.String({ default: "postgres", minLength: 1 }),
  port: Type.Integer({ default: 5432, minimum: 1, maximum: 65535 }),
  poolMax: Type.Integer({ default: 5, minimum: 1 }),
  connectTimeoutMs: Type.Integer({ default: 5000, minimum: 1 }),
  idleInTransactionTimeoutMs: Type.Integer({ default: 30000, minimum: 1 }),
  defaultStatementTimeoutMs: Type.Integer({ default: 10000, minimum: 1 }),
}, { default: {} });
export type DbSettings = Static<typeof DbSettings>;

/** The database name for a service: every `-` becomes `_` (`sample-peer` is `sample_peer`). */
export function dbName(service: string): string {
  return service.replaceAll("-", "_");
}
