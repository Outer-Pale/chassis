import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import Value from "typebox/value";
import Type from "typebox";
import { describe, expect, it } from "vitest";
import { DeclarationsV1, defineService } from "@outer-pale/chassis-core";

const main = new URL("./fixtures/svc/main.ts", import.meta.url).pathname;
const withSecret = new URL("./fixtures/svc/with-secret.ts", import.meta.url).pathname;
const bin = new URL("../bin/chassis.js", import.meta.url).pathname;
const cfg = (name: string) => new URL(`./fixtures/svc/${name}`, import.meta.url).pathname;

const cleanEnv = () => {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(GREETING|REGION|LIMIT|USES__)/.test(k)) delete env[k];
  return env;
};

function start(config: string, extra: Record<string, string> = {}) {
  const r = spawnSync("node", [main], {
    encoding: "utf8",
    timeout: 3000,
    killSignal: "SIGKILL",
    env: { ...cleanEnv(), FIXTURE_CONFIG: cfg(config), ...extra },
  });
  const errors = r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { event: string; msg: string })
    .filter((l) => l.event === "chassis.config.invalid");
  return { r, errors };
}

describe("defineService refuses to start (REQ-3.1)", () => {
  it("a missing required setting gives a non-zero exit and names the setting", () => {
    const { r, errors } = start("missing.yaml");
    expect(r.status).toBe(1);
    expect(errors.length).toBe(1);
    expect(errors[0]?.msg).toContain("region");
  });

  it("two missing settings and one invalid value give three listed errors in one run", () => {
    const { r, errors } = start("three.yaml");
    expect(r.status).toBe(1);
    expect(errors.length).toBe(3);
    const text = errors.map((e) => e.msg).join("\n");
    for (const name of ["greeting", "region", "limit"]) expect(text).toContain(name);
  });

  it("a valid configuration starts", () => {
    const r = spawnSync("node", [main], {
      encoding: "utf8",
      timeout: 1500,
      killSignal: "SIGKILL",
      env: { ...cleanEnv(), FIXTURE_CONFIG: cfg("config.yaml") },
    });
    expect(r.stdout).toContain("fixture.ready");
  });
});

describe("chassis config describe", () => {
  it("prints each setting with its source and no secret value", () => {
    const r = spawnSync("node", [bin, "config", "describe", "--service", withSecret], {
      encoding: "utf8",
      env: { ...cleanEnv(), GREETING: "hi" },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('greeting = "hi" (override from GREETING)');
    expect(r.stdout).toContain("db-password = <hidden> (secret file)");
    expect(r.stdout).not.toContain("hunter2");
  });
});

describe("defineService database declaration (D-07)", () => {
  const define = (database?: { poolMax: number }) =>
    defineService({
      name: "sample",
      config: { schema: Type.Object({}), file: "none.yaml" },
      http: { routes: [] },
      ...(database === undefined ? {} : { database }),
    });

  it("exports database: { poolMax: 10 } when given", () => {
    expect(define({ poolMax: 10 }).declarations().database).toEqual({ poolMax: 10 });
  });

  it("exports no database key when absent", () => {
    expect("database" in define().declarations()).toBe(false);
  });
});

describe("defineService events (D-14, D-20)", () => {
  const events = {
    schemaBase: "https://schemas.example.test/sample",
    aggregates: ["example"],
    types: [
      { type: "sample.example.created.v1", aggregate: "example", kind: "state" as const, major: 1, rev: 1 },
    ],
    commands: [],
    audits: [],
    subscriptions: [
      { subscriber: "sample.example", topic: "sample.example", mode: "inTransaction" as const, types: [] },
    ],
    commandTargets: [],
    acceptsCommandsFrom: [],
  };
  const base = {
    name: "sample",
    config: { schema: Type.Object({}), file: cfg("config.yaml") },
    http: { routes: [] },
  };

  it("exports the events block, and the v1 schema accepts it", () => {
    const decl = defineService({ ...base, events }).declarations();
    expect(decl.events).toEqual(events);
    const schema = JSON.parse(readFileSync(new URL("../schema/declarations.v1.json", import.meta.url), "utf8"));
    expect(schema.properties.events.additionalProperties).toBe(false);
    expect(Value.Check(DeclarationsV1, decl)).toBe(true);
  });

  it("a service without events exports no events key", () => {
    expect("events" in defineService(base).declarations()).toBe(false);
  });

  it("refuses a subscriber outside the service's prefix", () => {
    const bad = { ...events, subscriptions: [{ ...events.subscriptions[0]!, subscriber: "other.x" }] };
    expect(() => defineService({ ...base, events: bad })).toThrow(/other\.x/);
  });
});

describe("defineService authz (D-10, D-13, D-28)", () => {
  const events = {
    schemaBase: "https://schemas.example.test/sample",
    aggregates: ["example"],
    types: [],
    commands: [],
    audits: [],
    subscriptions: [],
    commandTargets: ["permissions"],
    acceptsCommandsFrom: [],
  };
  const authz = {
    calls: ["permissions"],
    model: "src/authz/model.fga",
    relations: [
      { type: "sample_example", relation: "viewer", sensitive: false },
      { type: "sample_example", relation: "owner", sensitive: true },
    ],
  };
  const base = {
    name: "sample",
    config: { schema: Type.Object({}), file: cfg("config.yaml") },
    http: { routes: [] },
  };

  it("define-service: authz registration exports calls and the authz block", () => {
    const decl = defineService({ ...base, events, authz }).declarations();
    expect(decl.calls).toEqual(["permissions"]);
    expect(decl.authz).toEqual({ model: authz.model, relations: authz.relations });
    expect(Value.Check(DeclarationsV1, decl)).toBe(true);
  });

  it("a service without authz exports empty calls and no authz key", () => {
    const decl = defineService(base).declarations();
    expect(decl.calls).toEqual([]);
    expect("authz" in decl).toBe(false);
  });

  it("authz-without-permissions-target: refuses authz without the permissions command target", () => {
    const none = { ...events, commandTargets: [] };
    expect(() => defineService({ ...base, events: none, authz })).toThrow(/authz\(\).*events\(\{ commandTargets \}\)|"permissions" command target/);
    expect(() => defineService({ ...base, authz })).toThrow(/authz\(\)/);
  });

  it("exports acceptsOnBehalfOf on a route when declared", () => {
    const decl = defineService({
      ...base,
      http: { routes: [{ method: "POST", path: "/v1/grants", auth: "internal", callers: "service", idempotent: true, acceptsOnBehalfOf: true }] },
    }).declarations();
    expect(decl.http.routes[0]?.acceptsOnBehalfOf).toBe(true);
    expect(Value.Check(DeclarationsV1, decl)).toBe(true);
  });
});
