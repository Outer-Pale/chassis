import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Type from "typebox";
import { describe, expect, it } from "vitest";
import { describeConfig } from "../src/config/describe.js";
import { ConfigError, loadConfig, loadConfigOrExit } from "../src/config/load.js";

const Schema = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    logLevel: Type.String({ default: "info" }),
    http: Type.Object({ port: Type.Integer({ minimum: 1, maximum: 65535 }) }),
  },
  { additionalProperties: false },
);

const fixture = (name: string) =>
  new URL(`./fixtures/config/${name}`, import.meta.url).pathname;

function secretsRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "chassis-secrets-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(root, name), content);
  }
  return root;
}

const base = (over: object = {}) => ({
  schema: Schema,
  file: fixture("config.yaml"),
  env: {},
  secrets: ["db-password"],
  secretsRoot: secretsRoot({ "db-password": "hunter2-value" }),
  ...over,
});

describe("loadConfig", () => {
  it("reads the file, fills defaults and records each source", () => {
    const cfg = loadConfig(base());
    expect(cfg.settings).toEqual({ name: "sample", logLevel: "info", http: { port: 8081 } });
    expect(cfg.sources["http.port"]).toEqual({ kind: "file" });
    expect(cfg.sources["logLevel"]).toEqual({ kind: "default" });
  });

  it("applies a validated environment override and marks it", () => {
    const cfg = loadConfig(base({ env: { HTTP__PORT: "9090", LOG_LEVEL: "debug", PATH: "/bin" } }));
    expect(cfg.settings.http.port).toBe(9090);
    expect(cfg.settings.logLevel).toBe("debug");
    expect(cfg.sources["http.port"]).toEqual({ kind: "override", variable: "HTTP__PORT" });
  });

  it("two invalid values and one secret override give three errors", () => {
    let caught: unknown;
    try {
      loadConfig(base({ file: fixture("bad.yaml"), env: { DB_PASSWORD: "from-env-xyz" } }));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    const errors = (caught as ConfigError).errors;
    expect(errors).toHaveLength(3);
    expect(errors.join("\n")).not.toContain("from-env-xyz");
  });

  it("an override that fails validation is an error", () => {
    expect(() => loadConfig(base({ env: { HTTP__PORT: "abc" } }))).toThrow(ConfigError);
  });

  it("reads a secret verbatim from its file, trailing newline included", () => {
    const cfg = loadConfig(base({ secretsRoot: secretsRoot({ "db-password": "a b\n" }) }));
    expect(cfg.secret("db-password")).toBe("a b\n");
  });

  it("a secret's name in the environment changes nothing but is refused", () => {
    expect(() => loadConfig(base({ env: { "db-password": "x" } }))).toThrow(ConfigError);
  });

  it("a missing secret file is an error", () => {
    const err = (() => {
      try {
        loadConfig(base({ secretsRoot: secretsRoot({}) }));
      } catch (e) {
        return e as ConfigError;
      }
    })();
    expect(err?.errors).toHaveLength(1);
    expect(err?.errors[0]).toContain("db-password");
  });

  it("the default secrets root is /run/secrets/chassis", () => {
    const err = (() => {
      try {
        loadConfig({ ...base(), secretsRoot: undefined });
      } catch (e) {
        return e as ConfigError;
      }
    })();
    expect(err?.errors[0]).toContain("/run/secrets/chassis/db-password");
  });
});

describe("describeConfig", () => {
  it("shows sources, marks the override and hides every secret value", () => {
    const cfg = loadConfig(base({ env: { HTTP__PORT: "9090" } }));
    const out = describeConfig(cfg).join("\n");
    expect(out).toContain("http.port = 9090 (override from HTTP__PORT)");
    expect(out).toContain('name = "sample" (file)');
    expect(out).toContain('logLevel = "info" (default)');
    expect(out).toContain("db-password = <hidden>");
    expect(out).not.toContain("hunter2-value");
  });
});

describe("loadConfigOrExit", () => {
  it("prints every error, no secret value, and exits non-zero", () => {
    const lines: string[] = [];
    let code: number | undefined;
    const opts = base({ file: fixture("bad.yaml"), env: { DB_PASSWORD: "from-env-xyz" } });
    expect(() =>
      loadConfigOrExit(opts, {
        write: (l) => lines.push(l),
        exit: (c) => {
          code = c;
          throw new Error("exit");
        },
      }),
    ).toThrow("exit");
    expect(code).toBe(1);
    expect(lines).toHaveLength(3);
    expect(lines.join("\n")).not.toContain("from-env-xyz");
    expect(lines.join("\n")).not.toContain("hunter2-value");
  });
});
