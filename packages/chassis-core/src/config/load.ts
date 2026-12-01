import { readFileSync } from "node:fs";
import { join } from "node:path";
import Value from "typebox/value";
import type { TObject, TSchema } from "typebox";
import type { Static } from "typebox";
import { parse } from "yaml";
import { readSecret, secretsRootDefault } from "./secrets.js";

/** Where a setting's value came from. */
export type ConfigSource =
  | { kind: "file" }
  | { kind: "default" }
  | { kind: "override"; variable: string };

/** Every problem found while loading the configuration, reported together. */
export class ConfigError extends Error {
  readonly errors: readonly string[];
  constructor(errors: readonly string[]) {
    super(`invalid configuration: ${errors.length} error(s)\n${errors.join("\n")}`);
    this.name = "ConfigError";
    this.errors = errors;
  }
}

/** The loaded configuration. Secret values are reachable only through `secret()`. */
export interface LoadedConfig<S extends TObject> {
  readonly settings: Static<S>;
  /** Source of each setting, keyed by dotted path. */
  readonly sources: Readonly<Record<string, ConfigSource>>;
  /** Names of the declared secrets. */
  readonly secretNames: readonly string[];
  secret(name: string): string;
}

/** Inputs for {@link loadConfig}. */
export interface LoadConfigOptions<S extends TObject> {
  schema: S;
  /** Path of the YAML config file. */
  file: string;
  env: Readonly<Record<string, string | undefined>>;
  /** Names of the secrets; each is read from `<secretsRoot>/<name>`. */
  secrets?: readonly string[];
  /** Defaults to `/run/secrets/chassis`. Tests pass a temporary directory. */
  secretsRoot?: string;
}

type Plain = Record<string, unknown>;

const envName = (path: string[]): string =>
  path.map((p) => p.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toUpperCase()).join("__");

function leaves(schema: TSchema, path: string[] = []): { path: string[]; schema: TSchema }[] {
  const props = (schema as { properties?: Record<string, TSchema> }).properties;
  if (props === undefined) return [{ path, schema }];
  return Object.entries(props).flatMap(([k, s]) => leaves(s, [...path, k]));
}

function getAt(obj: unknown, path: string[]): unknown {
  let cur: unknown = obj;
  for (const p of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Plain)[p];
  }
  return cur;
}

function setAt(obj: Plain, path: string[], value: unknown): void {
  let cur = obj;
  for (const p of path.slice(0, -1)) {
    const next = cur[p];
    if (next === null || typeof next !== "object") cur[p] = {};
    cur = cur[p] as Plain;
  }
  cur[path[path.length - 1] as string] = value;
}

/**
 * Load the configuration: YAML file, validated environment overrides, secret files.
 * Everything is validated in one pass; every problem is listed in the thrown {@link ConfigError}.
 */
export function loadConfig<S extends TObject>(opts: LoadConfigOptions<S>): LoadedConfig<S> {
  const errors: string[] = [];
  const root = opts.secretsRoot ?? secretsRootDefault;
  const secretNames = opts.secrets ?? [];

  let raw: Plain = {};
  try {
    const parsed: unknown = parse(readFileSync(opts.file, "utf8"));
    if (parsed !== null && parsed !== undefined) raw = parsed as Plain;
  } catch (e) {
    errors.push(`config file ${opts.file}: ${(e as Error).message}`);
  }

  const sources: Record<string, ConfigSource> = {};
  for (const leaf of leaves(opts.schema)) {
    const key = leaf.path.join(".");
    const variable = envName(leaf.path);
    const fromEnv = opts.env[variable];
    if (fromEnv !== undefined) {
      setAt(raw, leaf.path, Value.Convert(leaf.schema, fromEnv));
      sources[key] = { kind: "override", variable };
    } else {
      sources[key] = getAt(raw, leaf.path) === undefined ? { kind: "default" } : { kind: "file" };
    }
  }

  const filled = Value.Default(opts.schema, raw);
  for (const e of Value.Errors(opts.schema, filled)) {
    const at = e.instancePath === "" ? "/" : e.instancePath;
    const missing = (e.params as { requiredProperties?: string[] }).requiredProperties;
    if (e.keyword === "required" && missing !== undefined) {
      // One error per missing setting, so the count is the number of faults.
      for (const name of missing) errors.push(`${at === "/" ? "" : at}/${name}: is required`);
      continue;
    }
    const key = at.split("/").filter(Boolean).join(".");
    const src = sources[key];
    const from = src?.kind === "override" ? ` (override from ${src.variable})` : "";
    errors.push(`${at}${from}: ${e.message}`);
  }

  const values = new Map<string, string>();
  for (const name of secretNames) {
    const variable = envName([name]);
    if (opts.env[name] !== undefined || opts.env[variable] !== undefined) {
      errors.push(
        `secret ${name}: must not be set in the environment (${variable}); it is read only from ${join(root, name)}`,
      );
      continue;
    }
    try {
      values.set(name, readSecret(root, name));
    } catch {
      errors.push(`secret ${name}: cannot read ${join(root, name)}`);
    }
  }

  if (errors.length > 0) throw new ConfigError(errors);

  return {
    settings: filled as Static<S>,
    sources,
    secretNames,
    secret(name: string): string {
      const v = values.get(name);
      if (v === undefined) throw new Error(`unknown secret ${name}`);
      return v;
    },
  };
}

/** Where {@link loadConfigOrExit} writes errors and how it stops the process. */
export interface ExitHooks {
  write(line: string): void;
  exit(code: number): never;
}

/** Load the configuration, or print every error and stop with a non-zero exit. */
export function loadConfigOrExit<S extends TObject>(
  opts: LoadConfigOptions<S>,
  hooks: ExitHooks = {
    write: (line) => process.stdout.write(`${line}\n`),
    exit: (code) => process.exit(code),
  },
): LoadedConfig<S> {
  try {
    return loadConfig(opts);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    for (const line of e.errors) hooks.write(line);
    return hooks.exit(1);
  }
}
