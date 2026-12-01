import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Lifecycle } from "@outer-pale/chassis-core";
import { createDb, DB_PASSWORD_SECRET, defineAggregate, type Db, type DbSettings } from "@outer-pale/chassis-db";
import type { DB } from "./db-types.ts";

/** The example aggregate: `trx.change(examples, id, version, ...)` checks and bumps `examples.version`. */
export const examples = defineAggregate({ type: "example", table: "examples" });

let current: Db<DB> | undefined;

/**
 * Opens the service's database as `<db>_app` and makes it the one `db()` returns. `/readyz` fails while the
 * database is down or a migration shipped in the image has not been applied (the `<service>-migrate`
 * container applies them; a service never migrates on start-up).
 */
export function openDb(opts: { service: string; settings: DbSettings; password: string; lifecycle?: Lifecycle }): Db<DB> {
  current = createDb<DB>({
    service: opts.service,
    settings: opts.settings,
    password: opts.password,
    ...(opts.lifecycle === undefined ? {} : { lifecycle: opts.lifecycle }),
    migrations: { serviceDir: new URL("..", import.meta.url).pathname },
  });
  return current;
}

/** The database the routes use. Routes are declared before the database exists, so they look it up when a request arrives. */
export function db(): Db<DB> {
  if (current === undefined) throw new Error("the database is not open: call openDb() before serving requests");
  return current;
}

/** Reads the database password the platform mounts for this service. */
export function readDbPassword(secretsRoot = "/run/secrets/chassis"): string {
  return readFileSync(join(secretsRoot, DB_PASSWORD_SECRET), "utf8");
}
