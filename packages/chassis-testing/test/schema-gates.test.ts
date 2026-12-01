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

  it("additive-rev-passes: an added optional property", () => {
    expect(schemaGates({ dir: tempRepo("pass-additive"), baseRef: "HEAD" })).toEqual({ ok: true, findings: [] });
  });

  const breaking = (name: string): string[] => {
    const r = gates(name);
    expect(r.map((f) => f.gate)).toEqual(r.map(() => "breaking-revision"));
    return schemaGates({ dir: tempRepo(name), baseRef: "HEAD" }).findings.map((f) => f.message);
  };

  it("breaking-rev-fails: a removed property", () => {
    expect(breaking("fail-removed-prop")).toEqual(["2 vs 1: #/properties/name: property removed or renamed"]);
  });

  it("retyped-fails", () => {
    expect(breaking("fail-retyped")).toEqual(['2 vs 1: #/properties/name: type changed from "string" to "integer"']);
  });

  it("new-required-fails", () => {
    expect(breaking("fail-new-required")).toEqual(["2 vs 1: #: name is newly required"]);
  });

  it("narrowed-enum-fails", () => {
    expect(breaking("fail-narrowed-enum")).toEqual(['2 vs 1: #/properties/status: enum narrowed, no longer allows ["closed"]']);
  });

  it("checked-against-every-earlier: rev 3 is compared with revs 1 and 2", () => {
    expect(breaking("fail-rev3").sort()).toEqual([
      "3 vs 1: #/properties/name: property removed or renamed",
      "3 vs 2: #/properties/name: property removed or renamed",
    ]);
  });

  it("unknown-keyword: fails closed", () => {
    expect(gates("fail-unknown-keyword")).toEqual([{ gate: "unknown-keyword", file: "sample.example.created.v1/1.json" }]);
  });

  it("rev-sequence: a gap fails", () => {
    expect(gates("fail-rev-gap")).toEqual([{ gate: "rev-sequence", file: "sample.example.created.v1" }]);
  });

  it("file-name: a file outside <ce_type>/<rev>.json fails", () => {
    expect(gates("fail-file-name").map((f) => f.gate)).toEqual(["file-name"]);
  });

  it("base-ref: an unknown ref inside git fails, a missing one too", () => {
    const dir = tempRepo("pass");
    expect(schemaGates({ dir, baseRef: "no-such-ref" }).findings.map((f) => f.gate)).toEqual(["base-ref"]);
    expect(schemaGates({ dir }).findings.map((f) => f.gate)).toEqual(["base-ref"]);
    expect(schemaGates({ dir, baseRef: "--upload-pack=x" }).findings.map((f) => f.gate)).toEqual(["base-ref"]);
  });

  it("base-ref: outside git the edited-revision gate is skipped", () => {
    const root = mkdtempSync(join(tmpdir(), "sg-"));
    temps.push(root);
    cpSync(join(FIXTURES, "fail-edited", "head"), root, { recursive: true });
    expect(schemaGates({ dir: root })).toEqual({ ok: true, findings: [] });
  });
});
