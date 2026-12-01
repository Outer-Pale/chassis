import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import type { TSchema } from "typebox";
import { PROBLEM_TYPE_BASE, Problem } from "./problem.js";
import type { RouteDeclaration } from "./routes.js";

/** What the OpenAPI document is built from. */
export interface OpenApiInput {
  /** The service name; the document is written to `<out>/<name>/openapi.yaml`. */
  name: string;
  routes: readonly RouteDeclaration[];
}

type Json = Record<string, unknown>;

/** A TypeBox schema as plain JSON Schema (its symbol keys are not serialised). */
const plain = (schema: TSchema): Json => JSON.parse(JSON.stringify(schema)) as Json;

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** `GET /v1/examples/{id}` becomes `getV1ExamplesById`. */
function operationId(method: string, path: string): string {
  const parts = path
    .split("/")
    .filter((p) => p !== "")
    .map((p) => {
      const param = /^\{(.+)\}$/.exec(p);
      const word = param?.[1] ?? p;
      return `${param === null ? "" : "By"}${word.charAt(0).toUpperCase()}${word.slice(1)}`;
    });
  return `${method.toLowerCase()}${parts.join("")}`;
}

function parametersOf(where: "path" | "query", schema: TSchema | undefined): Json[] {
  if (schema === undefined) return [];
  const s = plain(schema);
  const required = new Set((s["required"] as string[] | undefined) ?? []);
  return Object.entries((s["properties"] as Record<string, Json> | undefined) ?? {}).map(([name, sub]) => ({
    name,
    in: where,
    required: where === "path" || required.has(name),
    schema: sub,
  }));
}

/** True when the route's 200 response has an `items` array: a list route (REQ-4.10). */
function isList(route: RouteDeclaration): boolean {
  const ok = route.schema.response[200];
  const items = ok === undefined ? undefined : (plain(ok)["properties"] as Record<string, Json> | undefined)?.["items"];
  return route.method === "GET" && items?.["type"] === "array";
}

/** Builds the OpenAPI 3.1 document of a service from its routes and schemas (REQ-4.3). */
export function buildOpenApi(input: OpenApiInput): Json {
  const paths: Record<string, Json> = {};
  for (const route of input.routes) {
    const responses: Record<string, Json> = {};
    for (const [code, schema] of Object.entries(route.schema.response)) {
      responses[code] =
        code === "204"
          ? { description: "No content" }
          : { description: `Response ${code}`, content: { "application/json": { schema: plain(schema) } } };
    }
    // Every route can answer with a Problem (D-09); the default response says so.
    responses["default"] = {
      description: "Problem",
      content: { "application/problem+json": { schema: { $ref: "#/components/schemas/Problem" } } },
    };
    const parameters = [...parametersOf("path", route.schema.params), ...parametersOf("query", route.schema.query)];
    const operation: Json = {
      operationId: operationId(route.method, route.path),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(route.schema.body === undefined
        ? {}
        : { requestBody: { required: true, content: { "application/json": { schema: plain(route.schema.body) } } } }),
      responses,
      ...(isList(route) ? { "x-chassis-list": true } : {}),
    };
    (paths[route.path] ??= {})[route.method.toLowerCase()] = operation;
  }

  const problem = plain(Problem);
  const props = problem["properties"] as Record<string, Json>;
  props["type"] = { ...props["type"], format: "uri", pattern: `^${escapeRegex(PROBLEM_TYPE_BASE)}` };
  return {
    openapi: "3.1.0",
    info: { title: input.name, version: "1.0.0" },
    paths,
    components: { schemas: { Problem: problem } },
  };
}

/** The committed text: sorted keys, so the same routes always give the same bytes. */
export function renderOpenApi(input: OpenApiInput): string {
  return stringify(buildOpenApi(input), { sortMapEntries: true, lineWidth: 0 });
}

/** Writes `<outDir>/<name>/openapi.yaml` and returns its path. */
export function exportOpenApi(input: OpenApiInput, outDir: string): string {
  const file = join(outDir, input.name, "openapi.yaml");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, renderOpenApi(input));
  return file;
}
