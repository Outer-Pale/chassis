import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * The squawk rules that fail a migration: concurrent indexes, lock and statement timeouts
 * (the split of the deprecated alias `require-timeout-settings`), constraints added `not valid`,
 * and required columns without a default. squawk's default set is wider and fails correct files,
 * so findings are filtered to these (E06 MG-4, D-10).
 */
export const ENFORCED_RULES: readonly string[] = [
  "require-concurrent-index-creation",
  "require-lock-timeout",
  "require-statement-timeout",
  "constraint-missing-not-valid",
  "adding-not-nullable-field",
  "adding-required-field",
];

/** squawk's destructive-change rules, counted as the additive-only gate. */
export const ADDITIVE_RULES: readonly string[] = [
  "ban-drop-column",
  "ban-drop-table",
  "renaming-column",
  "renaming-table",
  "changing-column-type",
];

/** Which gate a finding belongs to. */
export type MigrationGate =
  | "squawk"
  | "additive-only"
  | "released-file-changed"
  | "file-name"
  | "no-transaction-one-statement"
  | "base-ref";

/** One failed gate on one migration file. */
export interface MigrationFinding {
  readonly file: string;
  readonly gate: MigrationGate;
  /** The squawk rule, for the `squawk` and `additive-only` gates. */
  readonly rule?: string;
  readonly message: string;
}

/** The result of {@link migrationGates}. */
export interface MigrationGatesResult {
  readonly ok: boolean;
  readonly findings: readonly MigrationFinding[];
}

/** Inputs for {@link migrationGates}. */
export interface MigrationGatesOptions {
  /** The migrations directory. */
  readonly dir: string;
  /**
   * A git ref holding the released migrations. Files that exist there must be unchanged. Required
   * when `dir` is inside a git repository; ignored (the released-file gate is skipped) when it is not.
   */
  readonly baseRef?: string;
}

const NO_TX_MARKER = /^--\s*chassis:no-transaction\s*$/m;
const FILE_NAME = /^\d{4}_[a-z0-9][a-z0-9_]*\.sql$/;

interface SquawkFinding {
  readonly file: string;
  readonly rule_name: string;
  readonly message: string;
}

function squawkBin(): string {
  const pkg = createRequire(import.meta.url).resolve("squawk-cli/package.json");
  return join(dirname(pkg), "js", "bin", "squawk");
}

function runSquawk(files: readonly string[], assumeInTransaction: boolean): SquawkFinding[] {
  if (files.length === 0) return [];
  const args = [squawkBin(), "--reporter", "json", ...(assumeInTransaction ? ["--assume-in-transaction"] : []), ...files];
  // cwd is the temp directory so a service's own .squawk.toml cannot weaken the gate.
  const run = spawnSync(process.execPath, args, { cwd: tmpdir(), encoding: "utf8" });
  if (run.error) throw run.error;
  const out = run.stdout.trim();
  if (out === "") {
    if (run.status !== 0) throw new Error(`squawk failed (exit ${String(run.status)}): ${run.stderr}`);
    return [];
  }
  return JSON.parse(out) as SquawkFinding[];
}

function git(cwd: string, args: string[]): { ok: boolean; out: Buffer } {
  const run = spawnSync("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return { ok: run.status === 0, out: run.stdout };
}

/**
 * Count the statements in a SQL file other than `set` (the timeouts a no-transaction file needs),
 * ignoring comments, quoted strings and dollar-quoted bodies.
 */
function countStatements(sql: string): number {
  let count = 0;
  let pending = false;
  const begin = (rest: string): void => {
    if (!pending) {
      pending = true;
      if (!/^set\b/i.test(rest)) count += 1;
    }
  };
  let i = 0;
  while (i < sql.length) {
    const c = sql[i] as string;
    const rest = sql.slice(i);
    if (rest.startsWith("--")) {
      const nl = sql.indexOf("\n", i);
      i = nl === -1 ? sql.length : nl + 1;
    } else if (rest.startsWith("/*")) {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
    } else if (c === "'" || c === '"') {
      begin(rest);
      let j = i + 1;
      while (j < sql.length && !(sql[j] === c && sql[j + 1] !== c)) j += sql[j] === c ? 2 : 1;
      i = j + 1;
    } else if (c === "$" && /^\$[A-Za-z_]*\$/.test(rest)) {
      begin(rest);
      const tag = (/^\$[A-Za-z_]*\$/.exec(rest) as RegExpExecArray)[0];
      const end = sql.indexOf(tag, i + tag.length);
      i = end === -1 ? sql.length : end + tag.length;
    } else if (c === ";") {
      pending = false;
      i += 1;
    } else {
      if (!/\s/.test(c)) begin(rest);
      i += 1;
    }
  }
  return count;
}

/**
 * Run the migration file gates over a service's `migrations/` directory (E06 MG-4): squawk on the
 * enforced rules, released files unchanged against `baseRef`, additive-only changes, file names
 * `NNNN_<name>.sql`, and one statement in a `-- chassis:no-transaction` file.
 */
export function migrationGates(options: MigrationGatesOptions): MigrationGatesResult {
  const dir = resolve(options.dir);
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const findings: MigrationFinding[] = [];

  const contents = new Map(files.map((f) => [f, readFileSync(join(dir, f), "utf8")]));
  const isNoTx = (f: string): boolean => NO_TX_MARKER.test(contents.get(f) as string);

  for (const f of files) {
    if (!FILE_NAME.test(f)) {
      findings.push({ file: f, gate: "file-name", message: "migration files are named NNNN_<name>.sql" });
    }
    if (isNoTx(f) && countStatements(contents.get(f) as string) > 1) {
      findings.push({
        file: f,
        gate: "no-transaction-one-statement",
        message: "a -- chassis:no-transaction file holds exactly one statement besides `set` lines",
      });
    }
  }

  const txFiles = files.filter((f) => !isNoTx(f));
  const noTxFiles = files.filter(isNoTx);
  const squawkFindings = [
    ...runSquawk(txFiles.map((f) => join(dir, f)), true),
    ...runSquawk(noTxFiles.map((f) => join(dir, f)), false),
  ];
  for (const s of squawkFindings) {
    const file = s.file.slice(dir.length + 1);
    if (ENFORCED_RULES.includes(s.rule_name)) {
      findings.push({ file, gate: "squawk", rule: s.rule_name, message: s.message });
    } else if (ADDITIVE_RULES.includes(s.rule_name)) {
      findings.push({ file, gate: "additive-only", rule: s.rule_name, message: s.message });
    }
  }

  if (git(dir, ["rev-parse", "--is-inside-work-tree"]).ok) {
    const ref = options.baseRef;
    const listed = ref === undefined ? undefined : git(dir, ["ls-tree", "--name-only", ref, "./"]);
    if (ref === undefined || listed === undefined || !listed.ok) {
      findings.push({
        file: ".",
        gate: "base-ref",
        message: `baseRef ${ref === undefined ? "is required inside a git repository" : `${ref} is not a known ref`}`,
      });
    } else {
      for (const name of listed.out.toString("utf8").split("\n").filter((n) => n.endsWith(".sql"))) {
        const released = git(dir, ["show", `${ref}:./${name}`]);
        const current = contents.get(name);
        if (!released.ok) continue;
        if (current === undefined) {
          findings.push({ file: name, gate: "released-file-changed", message: "a released migration was removed" });
        } else if (!released.out.equals(Buffer.from(current, "utf8"))) {
          findings.push({ file: name, gate: "released-file-changed", message: "a released migration was edited; add a new file instead" });
        }
      }
    }
  }

  return { ok: findings.length === 0, findings };
}
