import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Value from "typebox/value";
import { DeclarationsV1, sortKeys } from "../declarations/schema.js";
import type { ServiceDefinition } from "../define-service.js";

/** The committed text: sorted keys, two-space indent, trailing newline. */
export function renderDeclarations(service: ServiceDefinition): string {
  const doc = service.declarations();
  const errors = [...Value.Errors(DeclarationsV1, doc)];
  if (errors.length > 0) {
    throw new Error(
      `declarations of ${service.name} do not match schema v1:\n${errors.map((e) => `${e.instancePath || "/"}: ${e.message}`).join("\n")}`,
    );
  }
  return `${JSON.stringify(sortKeys(doc), null, 2)}\n`;
}

/** Writes `<outDir>/<name>/declarations.json` and returns its path. */
export function exportDeclarations(service: ServiceDefinition, outDir: string): string {
  const text = renderDeclarations(service);
  const file = join(outDir, service.name, "declarations.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}
