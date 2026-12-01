import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { compareRevisions, UNKNOWN_KEYWORD } from "./schema-compat.js";

/** Which gate a finding belongs to. */
export type SchemaGate =
  | "edited-revision"
  | "breaking-revision"
  | "rev-sequence"
  | "unknown-keyword"
  | "file-name"
  | "base-ref";

/** One failed gate on one schema file. */
export interface SchemaFinding {
  readonly file: string;
  readonly gate: SchemaGate;
  readonly message: string;
}

/** The result of {@link schemaGates}. */
export interface SchemaGatesResult {
  readonly ok: boolean;
  readonly findings: readonly SchemaFinding[];
}

/** Inputs for {@link schemaGates}. */
export interface SchemaGatesOptions {
  /** The schemas directory, holding `<ce_type>/<rev>.json`. */
  readonly dir: string;
  /**
   * A git ref the pull request is based on. Revisions present in the merge-base tree of `HEAD` and
   * this ref must be unchanged. Required inside a git repository; ignored (the edited-revision gate
   * is skipped and every revision counts as new) outside one.
   */
  readonly baseRef?: string;
}

const TYPE_DIR = /^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+)+$/;
const REV_FILE = /^[1-9][0-9]*\.json$/;

function git(cwd: string, args: string[]): { ok: boolean; out: Buffer } {
  const run = spawnSync("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return { ok: run.status === 0, out: run.stdout };
}

/**
 * Run the schema revision gates over a service's schemas directory (E07 E7-S-2): a revision that
 * is in the merge-base tree must be byte for byte unchanged, read from git and never from the
 * published site (design-checkpoint R-1).
 */
export function schemaGates(options: SchemaGatesOptions): SchemaGatesResult {
  const dir = resolve(options.dir);
  const findings: SchemaFinding[] = [];
  const add = (file: string, gate: SchemaGate, message: string): void => {
    findings.push({ file, gate, message });
  };

  // current tree: ce_type -> rev -> bytes
  const current = new Map<string, Map<number, Buffer>>();
  for (const entry of readdirSync(dir).sort()) {
    const path = join(dir, entry);
    if (!statSync(path).isDirectory() || !TYPE_DIR.test(entry)) {
      add(entry, "file-name", "schemas are laid out as <ce_type>/<rev>.json");
      continue;
    }
    const revs = new Map<number, Buffer>();
    current.set(entry, revs);
    for (const f of readdirSync(path).sort()) {
      if (!REV_FILE.test(f) || !statSync(join(path, f)).isFile()) {
        add(`${entry}/${f}`, "file-name", "a revision file is named <rev>.json with rev a positive integer");
        continue;
      }
      revs.set(Number(f.slice(0, -5)), readFileSync(join(path, f)));
    }
  }

  const inGit = git(dir, ["rev-parse", "--is-inside-work-tree"]).ok;
  const published = new Set<string>();
  if (inGit) {
    const ref = options.baseRef;
    const base =
      ref === undefined || ref.startsWith("-") ? undefined : git(dir, ["merge-base", "HEAD", ref]);
    if (ref === undefined || base === undefined || !base.ok) {
      add(".", "base-ref", `baseRef ${ref === undefined ? "is required inside a git repository" : `${ref} is not a known ref`}`);
    } else {
      const sha = base.out.toString("utf8").trim();
      const listed = git(dir, ["ls-tree", "-r", "--name-only", sha, "./"]);
      for (const name of listed.out.toString("utf8").split("\n").filter((n) => n.endsWith(".json"))) {
        const [type, file] = name.split("/");
        if (type === undefined || file === undefined || !REV_FILE.test(file) || name.split("/").length !== 2) continue;
        const released = git(dir, ["show", `${sha}:./${name}`]);
        if (!released.ok) continue;
        published.add(name);
        const now = current.get(type)?.get(Number(file.slice(0, -5)));
        if (now === undefined) add(name, "edited-revision", "a published revision was removed");
        else if (!released.out.equals(now)) add(name, "edited-revision", "a published revision was edited; add a new revision instead");
      }
    }
  }

  for (const [type, revs] of current) {
    const numbers = [...revs.keys()].sort((a, b) => a - b);
    if (numbers.some((n, i) => n !== i + 1)) {
      add(type, "rev-sequence", `revisions are numbered 1..n with no gap, found ${numbers.join(", ")}`);
    }
    const parsed = new Map<number, unknown>();
    for (const n of numbers) {
      try {
        parsed.set(n, JSON.parse((revs.get(n) as Buffer).toString("utf8")));
      } catch {
        add(`${type}/${String(n)}.json`, "file-name", "not valid JSON");
      }
    }
    // Revisions not yet in the base are new: each is checked against every earlier revision.
    for (const n of numbers) {
      if (published.has(`${type}/${String(n)}.json`) || !parsed.has(n)) continue;
      const file = `${type}/${String(n)}.json`;
      const own = compareRevisions(parsed.get(n), parsed.get(n));
      for (const reason of own) add(file, "unknown-keyword", reason);
      if (own.length > 0) continue;
      for (const m of numbers.filter((x) => x < n && parsed.has(x))) {
        for (const reason of compareRevisions(parsed.get(m), parsed.get(n))) {
          add(file, reason.startsWith(UNKNOWN_KEYWORD) ? "unknown-keyword" : "breaking-revision", `${String(n)} vs ${String(m)}: ${reason}`);
        }
      }
    }
  }

  return { ok: findings.length === 0, findings };
}
