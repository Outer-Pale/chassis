import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { schemaGates } from "../src/schema-gates.js";

const FIXTURES = fileURLToPath(new URL("./fixtures/schema-gates/", import.meta.url));
const temps: string[] = [];

afterEach(() => {
  for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true });
});

/** A throwaway repository: `<fixture>/base` committed, then `<fixture>/head` copied over it. */
function tempRepo(name: string): string {
  const root = mkdtempSync(join(tmpdir(), "sg-"));
  temps.push(root);
  const dir = join(root, "schemas");
  const git = (...args: string[]): string => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(root, ".keep"), "");
  if (existsSync(join(FIXTURES, name, "base"))) cpSync(join(FIXTURES, name, "base"), dir, { recursive: true });
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  cpSync(join(FIXTURES, name, "head"), dir, { recursive: true });
  return dir;
}

function gates(name: string): { gate: string; file: string }[] {
  return schemaGates({ dir: tempRepo(name), baseRef: "HEAD" }).findings.map(({ gate, file }) => ({ gate, file }));
}

describe("schemaGates", () => {
  it("passes a first revision", () => {
    expect(schemaGates({ dir: tempRepo("pass"), baseRef: "HEAD" })).toEqual({ ok: true, findings: [] });
  });

  it("edited-revision-fails", () => {
    expect(gates("fail-edited")).toEqual([{ gate: "edited-revision", file: "sample.example.created.v1/1.json" }]);
  });
});
