import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { compilePayloadSchema } from "../define-event.js";

/** The installed schema of one `ce_type`: its highest revision. */
export interface InstalledSchema {
  readonly rev: number;
  problems(payload: unknown): string[];
}

/**
 * Loads `<dir>/<ce_type>/<rev>.json` for every type under `dir` and keeps the highest revision of each. A `ce_type`
 * carries its major, so the highest revision of the major is the highest revision of the type (step 1c). Unknown extra
 * fields pass; a missing or mistyped required field does not.
 */
export function loadSchemas(dir: string): Map<string, InstalledSchema> {
  const found = new Map<string, InstalledSchema>();
  for (const type of readdirSync(dir)) {
    if (!statSync(join(dir, type)).isDirectory()) continue;
    const revs = readdirSync(join(dir, type))
      .map((f) => /^([1-9][0-9]*)\.json$/.exec(f)?.[1])
      .filter((r): r is string => r !== undefined)
      .map(Number);
    if (revs.length === 0) continue;
    const rev = Math.max(...revs);
    const json = JSON.parse(readFileSync(join(dir, type, `${rev}.json`), "utf8")) as Record<string, unknown>;
    found.set(type, { rev, problems: compilePayloadSchema(json).problems });
  }
  return found;
}
