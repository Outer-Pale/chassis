import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const bin = new URL("../bin/chassis.js", import.meta.url).pathname;
const coreIndex = pathToFileURL(new URL("../dist/index.js", import.meta.url).pathname).href;

/** A service in a temp directory; `db` is the source of the stub `@outer-pale/chassis-db` it can resolve, if any. */
function service(name: string, db?: string): { dir: string; main: string; calls: string } {
  const dir = mkdtempSync(join(tmpdir(), "chassis-migrate-"));
  const calls = join(dir, "calls.json");
  const main = join(dir, "main.mjs");
  writeFileSync(
    main,
    `import { defineService } from ${JSON.stringify(coreIndex)};
export const service = defineService({
  name: ${JSON.stringify(name)},
  config: { schema: { type: "object", properties: {} }, file: ${JSON.stringify(join(dir, "config.yaml"))} },
  http: { routes: [] },
});
await service.start();
`,
  );
  if (db !== undefined) {
    const pkg = join(dir, "node_modules", "@outer-pale", "chassis-db");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@outer-pale/chassis-db", type: "module", exports: "./index.js" }));
    writeFileSync(join(pkg, "index.js"), db.replaceAll("CALLS", JSON.stringify(calls)));
  }
  return { dir, main, calls };
}

// NODE_PATH must not lead resolution to the chassis-db of this workspace: only the service's own node_modules count.
const env = { ...process.env, NODE_PATH: "" };
const run = (main: string, args: string[]) => spawnSync("node", [bin, "migrate", "--service", main, ...args], { encoding: "utf8", env });

const okStub = `
import { writeFileSync } from "node:fs";
export class MigrationDivergedError extends Error { track = "service"; }
export const migrateOptionsFromEnv = (o) => ({ ...o, fromEnv: true });
export const migrate = async (o) => { writeFileSync(CALLS, JSON.stringify(o)); return { applied: { chassis: ["0001_idempotency"], service: [] } }; };
`;

describe("chassis migrate (MG-1, MG-7)", () => {
  it("calls the service's chassis-db migrate with the captured name and the --dir service root", () => {
    const s = service("sample-peer", okStub);
    const r = run(s.main, ["--dir", s.dir]);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(JSON.parse(readFileSync(s.calls, "utf8"))).toEqual({ service: "sample-peer", serviceDir: s.dir, fromEnv: true });
    expect(r.stdout).toContain("chassis 1 applied");
    expect(r.stdout).not.toContain("DB__");
  });

  it("prints a clear error and exits 1 when chassis-db is not installed in the service", () => {
    const s = service("sample");
    const r = run(s.main, []);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("@outer-pale/chassis-db is not installed in this service");
  });

  it("exits 1 and prints the message when the migration history is diverged", () => {
    const s = service(
      "sample",
      `export class MigrationDivergedError extends Error { track = "service"; }
       export const migrateOptionsFromEnv = (o) => o;
       export const migrate = async () => { throw new MigrationDivergedError("service migrations diverged: x"); };`,
    );
    const r = run(s.main, []);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("service migrations diverged");
  });

  it("exits 1 and names the failed track for any other error", () => {
    const s = service(
      "sample",
      `export class MigrationDivergedError extends Error {}
       export const migrateOptionsFromEnv = (o) => o;
       export const migrate = async () => { throw new Error("chassis migrations failed: boom"); };`,
    );
    const r = run(s.main, []);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("chassis migrations failed: boom");
  });

  it("is listed in the usage text", () => {
    const r = spawnSync("node", [bin], { encoding: "utf8" });
    expect(r.stdout).toContain("migrate");
  });
});
