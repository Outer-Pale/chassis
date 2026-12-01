import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CAPTURE, CaptureStop, type ServiceDefinition } from "../define-service.js";
import { ConfigError } from "../config/load.js";
import { exportDeclarations } from "./declarations-export.js";

const usage = `usage: chassis <command> [--service <file>] [--out <dir>]
  declarations export   write <out>/<name>/declarations.json (out defaults to contracts)
  config describe       print every setting with its source, secrets hidden
--service defaults to src/main.ts`;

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
