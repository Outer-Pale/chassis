import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// 06-03 (OUT-331): docs/metrics.md lists every metric the chassis registers, and nothing else.

const root = fileURLToPath(new URL("../../..", import.meta.url));
const INSTRUMENTS: Record<string, string> = {
  createCounter: "counter",
  createUpDownCounter: "up-down counter",
  createHistogram: "histogram",
  createGauge: "gauge",
  createObservableGauge: "observable gauge",
  createObservableCounter: "observable counter",
  createObservableUpDownCounter: "observable up-down counter",
};

interface Metric {
  name: string;
  instrument: string;
  unit: string;
  pkg: string;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  );
}

/** Every instrument created in packages/<pkg>/src, its name resolved through a `const X = "..."` in the same file. */
function registered(): Metric[] {
  const found: Metric[] = [];
  for (const pkg of readdirSync(join(root, "packages"))) {
    let files: string[];
    try {
      files = sources(join(root, "packages", pkg, "src"));
    } catch {
      continue;
    }
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(new RegExp(`\\.(${Object.keys(INSTRUMENTS).join("|")})\\(([^,)]*)`, "g"))) {
        const kind = INSTRUMENTS[m[1]!]!;
        const ref = m[2]!.trim();
        // A name must be a double-quoted string or a `const X = "..."` in the same file; anything else fails the test.
        const name = /^"[^"]+"$/.test(ref) ? ref.slice(1, -1) : /^\w+$/.test(ref) ? new RegExp(`const ${ref} = "([^"]+)"`).exec(text)?.[1] : undefined;
        // The unit is in this call's options object, which ends at the first `})` after the name.
        const end = text.indexOf("})", m.index);
        const unit = /unit:\s*"([^"]*)"/.exec(text.slice(m.index, end === -1 ? undefined : end))?.[1] ?? "";
        found.push({ name: name ?? `unresolved ${ref} in ${file}`, instrument: kind, unit, pkg });
      }
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

/** The table rows of docs/metrics.md. */
function catalogue(): Metric[] {
  const rows = readFileSync(join(root, "docs", "metrics.md"), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("| `"));
  return rows
    .map((l) => {
      const cells = l.split("|").map((c) => c.trim());
      return { name: cells[1]!.replaceAll("`", ""), instrument: cells[2]!, unit: cells[3]!.replaceAll("`", ""), pkg: cells[5]! };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

describe("metric catalogue (06-03)", () => {
  it("docs/metrics.md matches the instruments the chassis packages register: name, instrument, unit and package", () => {
    const code = registered();
    expect(code.length).toBeGreaterThanOrEqual(4);
    expect(catalogue()).toEqual(code);
  });
});
