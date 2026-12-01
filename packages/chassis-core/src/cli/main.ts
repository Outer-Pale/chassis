import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CAPTURE, CaptureStop, type ServiceDefinition } from "../define-service.js";
import { ConfigError } from "../config/load.js";
import { exportDeclarations } from "./declarations-export.js";

const usage = `usage: chassis <command> [--service <file>] [--out <dir>]
  declarations export   write <out>/<name>/declarations.json (out defaults to contracts)
  config describe       print every setting with its source, secrets hidden
  openapi export        write <out>/<name>/openapi.yaml from the routes exported by --routes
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

/** Runs the command line and returns the exit code. */
export async function main(argv: readonly string[], write: (s: string) => void = (s) => process.stdout.write(s)): Promise<number> {
  const [a, b, ...rest] = argv;
  const file = flag(rest, "--service", "src/main.ts");
  try {
    if (a === "declarations" && b === "export") {
      const path = exportDeclarations(await capture(file), flag(rest, "--out", "contracts"));
      write(`wrote ${path}\n`);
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
