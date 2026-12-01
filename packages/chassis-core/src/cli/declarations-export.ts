import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Value from "typebox/value";
import { DeclarationsV1, sortKeys } from "../declarations/schema.js";
import { renderAsyncApi } from "../declarations/asyncapi.js";
import type { RevisionSchema, ServiceDefinition } from "../define-service.js";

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

const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";

/** Refuses a schema that is not 2020-12 or that closes its content model at the top level (ADR 0025, C0012 S-1). */
function checkSchema(s: RevisionSchema): void {
  const where = `${s.kind} schema ${s.type} rev ${s.rev}`;
  if (s.schema["$schema"] !== DRAFT_2020_12) throw new Error(`${where}: "$schema" must be ${DRAFT_2020_12}`);
  if (s.schema["additionalProperties"] === false) {
    throw new Error(`${where}: additionalProperties: false at the top level closes the content model; additions must stay compatible (ADR 0025)`);
  }
}

/**
 * Writes `<outDir>/<name>/declarations.json`, one `schemas/<type>/<rev>.json` per carried revision schema and,
 * for a service with `events`, `asyncapi.yaml`. Returns every written path, declarations.json first.
 */
export function exportDeclarations(service: ServiceDefinition, outDir: string): string[] {
  const text = renderDeclarations(service);
  const schemas = service.schemas();
  schemas.forEach(checkSchema);
  const root = join(outDir, service.name);
  const files: [string, string][] = [[join(root, "declarations.json"), text]];
  for (const s of schemas) {
    files.push([join(root, "schemas", s.type, `${s.rev}.json`), `${JSON.stringify(sortKeys(s.schema), null, 2)}\n`]);
  }
  const doc = service.declarations();
  if (doc.events !== undefined) files.push([join(root, "asyncapi.yaml"), renderAsyncApi(doc, schemas)]);
  for (const [file, body] of files) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
  return files.map(([f]) => f);
}
