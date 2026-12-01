import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { migrationGates } from "../src/migration-gates.js";

const FIXTURES = fileURLToPath(new URL("./fixtures/migration-gates/", import.meta.url));
const temps: string[] = [];

function tempRepo(from: string): { dir: string; sha: string } {
  const root = mkdtempSync(join(tmpdir(), "mg-"));
  temps.push(root);
  cpSync(from, join(root, "migrations"), { recursive: true });
  const git = (...args: string[]): string => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  return { dir: join(root, "migrations"), sha: git("rev-parse", "HEAD") };
}

function gates(name: string): { gate: string; rule?: string; file: string }[] {
  const result = migrationGates({ dir: join(FIXTURES, name) });
  return result.findings.map(({ gate, rule, file }) => ({ gate, file, ...(rule === undefined ? {} : { rule }) }));
}

afterEach(() => {
  for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true });
});

// The fixtures live inside the chassis repository, so squawk-only cases pass a throwaway copy outside git.
function outsideGit(name: string): string {
  const root = mkdtempSync(join(tmpdir(), "mg-"));
  temps.push(root);
  cpSync(join(FIXTURES, name), root, { recursive: true });
  return root;
}
function squawkRules(name: string, gate = "squawk"): string[] {
  return migrationGates({ dir: outsideGit(name) }).findings.filter((f) => f.gate === gate).map((f) => f.rule as string).sort();
}

describe("migrationGates", () => {
  it("passes the template migration", () => {
    expect(migrationGates({ dir: outsideGit("pass") })).toEqual({ ok: true, findings: [] });
  });

  it("fails an index created without concurrently", () => {
    expect(squawkRules("fail-index")).toEqual(["require-concurrent-index-creation"]);
  });

  it("fails a file without lock and statement timeouts", () => {
    expect(squawkRules("fail-timeout")).toEqual(["require-lock-timeout", "require-statement-timeout"]);
  });

  it("fails a constraint added without not valid", () => {
    expect(squawkRules("fail-not-valid")).toEqual(["constraint-missing-not-valid"]);
  });

  it("fails a not-null column without a default", () => {
    const rules = squawkRules("fail-not-null");
    expect(rules).toHaveLength(1);
    expect(["adding-not-nullable-field", "adding-required-field"]).toContain(rules[0]);
  });

  it("fails a released file that was edited", () => {
    const repo = tempRepo(join(FIXTURES, "fail-released", "base"));
    cpSync(join(FIXTURES, "fail-released", "head"), repo.dir, { recursive: true });
    const result = migrationGates({ dir: repo.dir, baseRef: repo.sha });
    expect(result.findings.map((f) => [f.gate, f.file])).toEqual([["released-file-changed", "0001_init.sql"]]);
  });

  it("fails a new file that drops a column", () => {
    expect(squawkRules("fail-additive", "additive-only")).toEqual(["ban-drop-column"]);
  });

  it("fails a file not named NNNN_name.sql", () => {
    expect(gates("fail-name").filter((f) => f.gate === "file-name")).toHaveLength(1);
  });

  it("fails a no-transaction file with two statements", () => {
    const f = migrationGates({ dir: outsideGit("fail-no-tx") }).findings;
    expect(f.map((x) => x.gate)).toContain("no-transaction-one-statement");
  });

  it("passes a no-transaction file with one statement", () => {
    const root = mkdtempSync(join(tmpdir(), "mg-"));
    temps.push(root);
    cpSync(join(FIXTURES, "fail-no-tx", "0002_two_statements.sql"), join(root, "0002_one_statement.sql"));
    execFileSync("sed", ["-i", "/examples_id_idx/d", join(root, "0002_one_statement.sql")]);
    expect(migrationGates({ dir: root })).toEqual({ ok: true, findings: [] });
  });

  it("passes when the base ref holds the same files", () => {
    const repo = tempRepo(join(FIXTURES, "pass"));
    expect(migrationGates({ dir: repo.dir, baseRef: repo.sha })).toEqual({ ok: true, findings: [] });
  });

  it("fails inside a git repository without a known base ref", () => {
    const repo = tempRepo(join(FIXTURES, "pass"));
    expect(migrationGates({ dir: repo.dir }).findings.map((f) => f.gate)).toEqual(["base-ref"]);
    expect(migrationGates({ dir: repo.dir, baseRef: "nope" }).findings.map((f) => f.gate)).toEqual(["base-ref"]);
  });
});
