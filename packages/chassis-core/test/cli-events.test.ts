import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const bin = new URL("../bin/chassis.js", import.meta.url).pathname;
const coreIndex = pathToFileURL(new URL("../dist/index.js", import.meta.url).pathname).href;

const events = {
  schemaBase: "https://schemas.example.test/sample",
  aggregates: ["example"],
  types: [],
  commands: [],
  audits: [],
  subscriptions: [{ subscriber: "sample.example", topic: "ev.sample.example", mode: "inTransaction", types: [] }],
  commandTargets: [],
  acceptsCommandsFrom: [],
};

/** A service in a temp directory; `stub` is the source of the stub `@outer-pale/chassis-events` it can resolve, if any. */
function service(stub?: string): { main: string; wiring: string; calls: string; closed: string } {
  const dir = mkdtempSync(join(tmpdir(), "chassis-events-cli-"));
  const calls = join(dir, "calls.json");
  const closed = join(dir, "closed");
  const main = join(dir, "main.mjs");
  writeFileSync(
    main,
    `import { defineService } from ${JSON.stringify(coreIndex)};
export const service = defineService({
  name: "sample",
  config: { schema: { type: "object", properties: {} }, file: ${JSON.stringify(join(dir, "config.yaml"))} },
  http: { routes: [] },
  events: ${JSON.stringify(events)},
});
await service.start();
`,
  );
  const wiring = join(dir, "wiring.mjs");
  writeFileSync(
    wiring,
    `import { writeFileSync } from "node:fs";
export const wiring = async () => ({ db: { tag: "the-db" }, handlers: [], close: async () => writeFileSync(${JSON.stringify(closed)}, "yes") });
`,
  );
  if (stub !== undefined) {
    const pkg = join(dir, "node_modules", "@outer-pale", "chassis-events");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@outer-pale/chassis-events", type: "module", exports: "./index.js" }));
    writeFileSync(join(pkg, "index.js"), stub.replaceAll("CALLS", JSON.stringify(calls)));
  }
  return { main, wiring, calls, closed };
}

// NODE_PATH must not lead resolution to the chassis-events of this workspace: only the service's own node_modules count.
const env = { ...process.env, NODE_PATH: "" };
const run = (s: { main: string; wiring: string }, args: string[]) =>
  spawnSync("node", [bin, "events", "discard", "--service", s.main, "--wiring", s.wiring, ...args], { encoding: "utf8", env });

const okStub = `
import { writeFileSync } from "node:fs";
export const discard = async (o) => { writeFileSync(CALLS, JSON.stringify(o)); return { topic: "ev.sample.example", partition: 0, offset: 7n, ceId: "ce-1" }; };
`;
const emptyStub = `export const discard = async () => undefined;`;

describe("chassis events discard (E7-C-11, D-26)", () => {
  it("loads chassis-events from the service and calls discard with the service name, subscriber and key", () => {
    const s = service(okStub);
    const r = run(s, ["sample.example", "A", "--reason", "poison"]);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(JSON.parse(readFileSync(s.calls, "utf8"))).toEqual({ db: { tag: "the-db" }, service: "sample", subscriber: "sample.example", key: "A", reason: "poison" });
    expect(r.stdout).toContain("discarded sample.example A: ev.sample.example/0/7 (ce_id ce-1)");
    expect(r.stdout).toContain("sample.audit.discard.v1");
    expect(readFileSync(s.closed, "utf8")).toBe("yes");
  });

  it("exits with a message naming the package when chassis-events is not installed", () => {
    const s = service();
    const r = run(s, ["sample.example", "A"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("@outer-pale/chassis-events is not installed");
  });

  it("says so when chassis-events has no discard", () => {
    const s = service("export const other = 1;");
    const r = run(s, ["sample.example", "A"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("@outer-pale/chassis-events has no discard; update it");
  });

  it("refuses a subscriber the service does not declare, and a missing key", () => {
    const s = service(okStub);
    const other = run(s, ["sample.other", "A"]);
    expect(other.status).toBe(1);
    expect(other.stdout).toContain("declares no subscriber sample.other");
    const short = run(s, ["sample.example"]);
    expect(short.status).toBe(2);
  });

  it("exits 1 when nothing is parked", () => {
    const s = service(emptyStub);
    const r = run(s, ["sample.example", "A"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("nothing parked for sample.example A");
  });
});
