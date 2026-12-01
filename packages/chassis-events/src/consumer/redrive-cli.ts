import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Db } from "@outer-pale/chassis-db";
import type { HandlerRegistration } from "./loop.js";
import type { OutsideHandlerRegistration } from "./outside-tx.js";
import { redrive } from "./redrive.js";

/** What a service gives the redrive CLI: its database (with the `events(...)` extension) and the handlers it subscribes with. */
export interface RedriveWiring {
  // D-25: any table type, so a service passes its typed Db<DB> with no cast.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly db: Db<any>;
  readonly handlers: readonly (HandlerRegistration | OutsideHandlerRegistration)[];
  /** Called when the command is done. Default: `db.destroy()`. */
  close?(): Promise<void>;
}

const CAPTURE = Symbol.for("chassis.declarations.capture");

interface Captured {
  name: string;
  declarations(): { events?: { subscriptions: { subscriber: string }[] } };
}

/** Imports the service's main file without starting it (as `chassis migrate --service` does) and returns its definition. */
async function capture(file: string): Promise<Captured> {
  let found: Captured | undefined;
  (globalThis as Record<symbol, unknown>)[CAPTURE] = (s: Captured) => {
    found = s;
  };
  try {
    await import(pathToFileURL(resolve(file)).href);
  } catch (e) {
    if ((e as Error).name !== "CaptureStop") throw e;
  } finally {
    delete (globalThis as Record<symbol, unknown>)[CAPTURE];
  }
  if (found === undefined) throw new Error(`${file} did not call defineService`);
  return found;
}

/** Loads the wiring module: it exports `wiring`, a {@link RedriveWiring} or a function (sync or async) returning one. */
export async function loadWiring(file: string): Promise<RedriveWiring> {
  const mod = (await import(pathToFileURL(resolve(file)).href)) as { wiring?: unknown };
  const w = typeof mod.wiring === "function" ? await (mod.wiring as () => unknown)() : mod.wiring;
  const wiring = w as Partial<RedriveWiring> | undefined;
  if (wiring?.db === undefined || !Array.isArray(wiring.handlers)) throw new Error(`${file} must export \`wiring\`: { db, handlers }`);
  return wiring as RedriveWiring;
}

export const DEFAULT_WIRING = "src/redrive-wiring.ts";

interface Parsed {
  service: string;
  wiring: string;
  reason?: string;
  positional: string[];
}

/** `--service <file>`, `--wiring <file>`, `--reason <text>` and the positional `<subscriber> <key>`. */
export function parseArgs(argv: readonly string[]): Parsed {
  const out: Parsed = { service: "src/main.ts", wiring: DEFAULT_WIRING, positional: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] as string;
    if (a === "--service" || a === "--wiring" || a === "--reason") {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} needs a value`);
      if (a === "--service") out.service = v;
      else if (a === "--wiring") out.wiring = v;
      else out.reason = v;
      i += 1;
    } else out.positional.push(a);
  }
  return out;
}

const USAGE = `usage: chassis-redrive [--service <main>] [--wiring <file>] <subscriber> <key>`;

/** The redrive command: `bin/redrive.js`. Prints one PASS or FAIL line and returns the exit code (E7-C-3). */
export async function redriveCli(argv: readonly string[], write: (s: string) => void = (s) => process.stdout.write(s)): Promise<number> {
  let args: Parsed;
  try {
    args = parseArgs(argv);
  } catch (e) {
    write(`${(e as Error).message}\n${USAGE}\n`);
    return 2;
  }
  const [subscriber, key] = args.positional;
  if (subscriber === undefined || key === undefined || args.positional.length !== 2) {
    write(`${USAGE}\n`);
    return 2;
  }
  let wiring: RedriveWiring | undefined;
  try {
    const service = await capture(args.service);
    const declared = service.declarations().events?.subscriptions.some((s) => s.subscriber === subscriber) === true;
    if (!declared) {
      write(`FAIL redrive ${subscriber} ${key}: ${service.name} declares no subscriber ${subscriber}\n`);
      return 1;
    }
    wiring = await loadWiring(args.wiring);
    const result = await redrive({ db: wiring.db, subscriber, key, handlers: wiring.handlers });
    if (result.failure === undefined) {
      write(`PASS redrive ${subscriber} ${key}: ${result.handled} handled\n`);
      return 0;
    }
    const f = result.failure;
    write(`FAIL redrive ${subscriber} ${key}: ${result.handled} handled, stopped at ${f.topic}/${f.partition}/${f.offset} (ce_id ${f.ceId}): ${f.reason}\n`);
    return 1;
  } catch (e) {
    write(`FAIL redrive ${subscriber} ${key}: ${(e as Error).message}\n`);
    return 1;
  } finally {
    if (wiring !== undefined) await (wiring.close === undefined ? wiring.db.destroy() : wiring.close());
  }
}
