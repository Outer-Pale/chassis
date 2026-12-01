import Type, { type Static } from "typebox";

const segment = String.raw`([A-Za-z0-9._~-]+|\{[A-Za-z][A-Za-z0-9_]*\})`;
const routePath = `^(/|(/${segment})+)$`;
const serviceName = "^[a-z][a-z0-9-]*$";

const Route = Type.Object(
  {
    method: Type.Union([
      Type.Literal("GET"),
      Type.Literal("POST"),
      Type.Literal("PUT"),
      Type.Literal("PATCH"),
      Type.Literal("DELETE"),
    ]),
    path: Type.String({ pattern: routePath }),
    timeoutMs: Type.Integer({ minimum: 1, maximum: 18000, default: 15000 }),
    auth: Type.Union([Type.Literal("internal"), Type.Literal("none-internal")]),
    callers: Type.Union([
      Type.Literal("person"),
      Type.Literal("service"),
      Type.Literal("both"),
    ]),
    public: Type.Literal(false),
    idempotent: Type.Boolean(),
  },
  { additionalProperties: false },
);

/**
 * Declarations schema v1: the contract between the chassis exporter
 * (`chassis declarations export`) and the Setpiece platform generator.
 */
export const DeclarationsV1 = Type.Object(
  {
    schemaVersion: Type.Literal(1),
    service: Type.Object(
      {
        name: Type.String({ pattern: serviceName }),
        chassisVersion: Type.String({
          pattern: String.raw`^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$`,
        }),
      },
      { additionalProperties: false },
    ),
    http: Type.Object(
      {
        port: Type.Integer({ minimum: 1, maximum: 65535, default: 8080 }),
        routes: Type.Array(Route),
      },
      { additionalProperties: false },
    ),
    uses: Type.Array(Type.String({ pattern: serviceName }), { uniqueItems: true }),
    secrets: Type.Array(Type.String({ pattern: "^[a-z][a-z0-9_-]*$" }), {
      uniqueItems: true,
    }),
    calls: Type.Array(Type.Unknown(), { maxItems: 0 }),
    database: Type.Optional(
      Type.Object(
        { poolMax: Type.Integer({ minimum: 1, maximum: 100 }) },
        { additionalProperties: false },
      ),
    ),
  },
  {
    additionalProperties: false,
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Chassis service declarations, schema version 1",
  },
);

/** The type of a declarations document. */
export type DeclarationsV1 = Static<typeof DeclarationsV1>;

export function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

/** The committed JSON Schema text: sorted keys, two-space indent, trailing newline. */
export function renderDeclarationsSchema(): string {
  return `${JSON.stringify(sortKeys(JSON.parse(JSON.stringify(DeclarationsV1))), null, 2)}\n`;
}
