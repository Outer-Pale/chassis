import type { TObject } from "typebox";
import type { LoadedConfig } from "./load.js";

function flatten(value: unknown, path: string[] = []): [string, unknown][] {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return Object.entries(value).flatMap(([k, v]) => flatten(v, [...path, k]));
  }
  return [[path.join("."), value]];
}

/** One line per setting, `name = value (source)`, then each secret as hidden. */
export function describeConfig<S extends TObject>(config: LoadedConfig<S>): string[] {
  const lines = flatten(config.settings).map(([name, value]) => {
    const src = config.sources[name];
    const how =
      src === undefined || src.kind === "default"
        ? "default"
        : src.kind === "file"
          ? "file"
          : `override from ${src.variable}`;
    return `${name} = ${JSON.stringify(value)} (${how})`;
  });
  return [...lines, ...config.secretNames.map((n) => `${n} = <hidden> (secret file)`)];
}
