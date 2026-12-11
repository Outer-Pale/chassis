import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CAPTURE, CaptureStop, type ServiceDefinition } from "../define-service.js";
import { ConfigError } from "../config/load.js";
import { exportDeclarations } from "./declarations-export.js";
import { chassisVersion } from "../version.js";

const usage = `usage: chassis <command> [--service <file>] [--out <dir>]
  declarations export   write <out>/<name>/declarations.json, schemas/ and asyncapi.yaml (out defaults to contracts)
  config describe       print every setting with its source, secrets hidden
  openapi export        write <out>/<name>/openapi.yaml from the routes exported by --routes
  migrate               apply the chassis and service migrations as <db>_owner (--dir is the service root, default .)
  version               print the installed chassis version
  events discard        remove a key's first parked record and audit it: events discard <subscriber> <key> [--reason <text>] [--wiring <file>]
--service defaults to src/main.ts, --routes to src/routes.ts`;

function flag(args: readonly string[], name: string, fallback: string): string {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? (args[i + 1] as string) : fallback;
}

/** Imports the service's main file without starting it and returns its definition. */
async function capture(file: string): Promise<ServiceDefinition> {
  let found: ServiceDefinition | undefined;
  (globalThis as Record<symbol, unknown>)[CAPTURE] = (s: ServiceDefinition) => {
    found = s;
  };
  try {
    await import(pathToFileURL(resolve(file)).href);
  } catch (e) {
    if (!(e instanceof CaptureStop) && (e as Error).name !== "CaptureStop") throw e;
  }
  if (found === undefined) throw new Error(`${file} did not call defineService`);
  return found;
}

/** The OpenAPI exporter of the service's own `@outer-pale/chassis-http`, so core needs no HTTP dependency. */
async function loadExporter(from: string): Promise<(input: { name: string; routes: unknown }, out: string) => string> {
  const path = createRequire(resolve(from)).resolve("@outer-pale/chassis-http");
  const mod = (await import(pathToFileURL(path).href)) as { exportOpenApi?: unknown };
  if (typeof mod.exportOpenApi !== "function") throw new Error("@outer-pale/chassis-http has no exportOpenApi; update it");
  return mod.exportOpenApi as (input: { name: string; routes: unknown }, out: string) => string;
}

interface DbModule {
  migrate(opts: unknown): Promise<unknown>;
  migrateOptionsFromEnv(opts: { service: string; serviceDir: string }): unknown;
  MigrationDivergedError: new (...args: never[]) => Error & { track: string };
}

/** The `@outer-pale/chassis-db` of the service itself, so core needs no database dependency. */
async function loadDb(from: string): Promise<DbModule> {
  let path: string;
  try {
    path = createRequire(resolve(from)).resolve("@outer-pale/chassis-db");
  } catch {
    throw new Error("@outer-pale/chassis-db is not installed in this service");
  }
  const mod = (await import(pathToFileURL(path).href)) as Partial<DbModule>;
  if (typeof mod.migrate !== "function" || typeof mod.migrateOptionsFromEnv !== "function") {
    throw new Error("@outer-pale/chassis-db has no migrate; update it");
  }
  return mod as DbModule;
}

interface EventsModule {
  discard(opts: { db: unknown; service: string; subscriber: string; key: string; reason?: string }): Promise<{ topic: string; partition: number; offset: bigint; ceId: string } | undefined>;
}

/** The `@outer-pale/chassis-events` of the service itself, so core needs no events dependency. */
async function loadEvents(from: string): Promise<EventsModule> {
  let path: string;
  try {
    path = createRequire(resolve(from)).resolve("@outer-pale/chassis-events");
  } catch {
    throw new Error("@outer-pale/chassis-events is not installed in this service");
  }
  const mod = (await import(pathToFileURL(path).href)) as Partial<EventsModule>;
  if (typeof mod.discard !== "function") throw new Error("@outer-pale/chassis-events has no discard; update it");
  return mod as EventsModule;
}

/** Runs the command line and returns the exit code. */
export async function main(argv: readonly string[], write: (s: string) => void = (s) => process.stdout.write(s)): Promise<number> {
  const [a, b, ...rest] = argv;
  const file = flag(rest, "--service", "src/main.ts");
  try {
    if (a === "version" && b === undefined) {
      write(`${chassisVersion}\n`);
      return 0;
    }
    if (a === "declarations" && b === "export") {
      for (const path of exportDeclarations(await capture(file), flag(rest, "--out", "contracts"))) write(`wrote ${path}\n`);
      return 0;
    }
    if (a === "openapi" && b === "export") {
      const routesFile = flag(rest, "--routes", "src/routes.ts");
      const service = await capture(file);
      const { routes } = (await import(pathToFileURL(resolve(routesFile)).href)) as { routes?: unknown };
      if (!Array.isArray(routes)) throw new Error(`${routesFile} must export \`routes\`, the service's route declarations`);
      const exportOpenApi = await loadExporter(file);
      write(`wrote ${exportOpenApi({ name: service.name, routes }, flag(rest, "--out", "contracts"))}\n`);
      return 0;
    }
    if (a === "migrate") {
      // Only the `<svc>-migrate` container runs this; a service never migrates on start-up (D-09).
      const flags = b === undefined ? rest : [b, ...rest]; // `migrate` has no subcommand, so b is the first flag
      const serviceFile = flag(flags, "--service", "src/main.ts");
      const service = await capture(serviceFile);
      const db = await loadDb(serviceFile);
      try {
        const options = db.migrateOptionsFromEnv({ service: service.name, serviceDir: resolve(flag(flags, "--dir", ".")) });
        const r = (await db.migrate(options)) as { applied: { chassis: string[]; service: string[] } };
        write(`migrated ${service.name}: chassis ${r.applied.chassis.length} applied, service ${r.applied.service.length} applied\n`);
        return 0;
      } catch (e) {
        if (e instanceof db.MigrationDivergedError) {
          write(`${e.message}\n`);
          return 1;
        }
        throw e;
      }
    }
    if (a === "events" && b === "discard") {
      // An operator's command from the service container's shell; no route reaches it (E7-C-3).
      const positional: string[] = [];
      for (let i = 0; i < rest.length; i += 1) {
        if (rest[i]?.startsWith("--") === true) i += 1;
        else positional.push(rest[i] as string);
      }
      const [subscriber, key] = positional;
      if (subscriber === undefined || key === undefined || positional.length !== 2) {
        write(`${usage}\n`);
        return 2;
      }
      const service = await capture(file);
      const declared = service.declarations().events?.subscriptions.some((s) => s.subscriber === subscriber) === true;
      if (!declared) throw new Error(`${service.name} declares no subscriber ${subscriber}`);
      const events = await loadEvents(file);
      const wiringFile = flag(rest, "--wiring", "src/redrive-wiring.ts");
      const mod = (await import(pathToFileURL(resolve(wiringFile)).href)) as { wiring?: unknown };
      const wiring = (typeof mod.wiring === "function" ? await (mod.wiring as () => unknown)() : mod.wiring) as { db?: unknown; close?: () => Promise<void> } | undefined;
      if (wiring?.db === undefined) throw new Error(`${wiringFile} must export \`wiring\`: { db, handlers }`);
      try {
        const reason = flag(rest, "--reason", "");
        const gone = await events.discard({ db: wiring.db, service: service.name, subscriber, key, ...(reason === "" ? {} : { reason }) });
        if (gone === undefined) {
          write(`nothing parked for ${subscriber} ${key}\n`);
          return 1;
        }
        write(`discarded ${subscriber} ${key}: ${gone.topic}/${gone.partition}/${gone.offset} (ce_id ${gone.ceId}), audited as ${service.name}.audit.discard.v1\n`);
        return 0;
      } finally {
        await (wiring.close ?? (wiring.db as { destroy(): Promise<void> }).destroy.bind(wiring.db))();
      }
    }
    if (a === "config" && b === "describe") {
      for (const line of (await capture(file)).describe()) write(`${line}\n`);
      return 0;
    }
  } catch (e) {
    if (e instanceof ConfigError) {
      for (const line of e.errors) write(`${line}\n`);
      return 1;
    }
    write(`${(e as Error).message}\n`);
    return 1;
  }
  write(`${usage}\n`);
  return 2;
}
