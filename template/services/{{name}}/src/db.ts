import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Authz } from "@outer-pale/chassis-authz";
import type { Lifecycle } from "@outer-pale/chassis-core";
import { createDb, DB_PASSWORD_SECRET, defineAggregate, type Db, type DbSettings } from "@outer-pale/chassis-db";
import type { DB } from "./db-types.ts";
import { ev } from "./events/example.ts";

/** The example aggregate: `trx.change(examples, id, version, ...)` checks and bumps `examples.version`. */
export const examples = defineAggregate({ type: "example", table: "examples" });

let current: Db<DB> | undefined;

/**
 * Opens the service's database as `<db>_app` and makes it the one `db()` returns. It carries the events extension, so a
 * transaction has `trx.publish` and a create, change or delete without an event fails at commit. With `authz` (see
 * src/authz.ts) it also carries authz's extension (`trx.grant`, and the revoke check at commit), after the events one, and
 * authz writes its refusal audits through it. `/readyz` fails while the
 * database is down or a migration shipped in the image has not been applied (the `<service>-migrate`
 * container applies them; a service never migrates on start-up).
 */
export function openDb(opts: { service: string; settings: DbSettings; password: string; lifecycle?: Lifecycle; authz?: Authz }): Db<DB> {
  current = createDb<DB>({
    service: opts.service,
    settings: opts.settings,
    password: opts.password,
    extensions: opts.authz === undefined ? [ev.extension] : [ev.extension, opts.authz.extension],
    ...(opts.lifecycle === undefined ? {} : { lifecycle: opts.lifecycle }),
    migrations: { serviceDir: new URL("..", import.meta.url).pathname },
  });
  opts.authz?.useDb(current);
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

