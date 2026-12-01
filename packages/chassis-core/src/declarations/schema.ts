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
    // Only the permissions service may set this (D-23); the generator and chassis-http refuse it elsewhere.
    acceptsOnBehalfOf: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const Authz = Type.Object(
  {
    model: Type.String({ pattern: "^[^\\s]+\\.fga$" }),
    relations: Type.Array(
      Type.Object(
        {
          type: Type.String({ pattern: "^[a-z][a-z0-9_]*$" }),
          relation: Type.String({ pattern: "^[a-z][a-z0-9_]*$" }),
          sensitive: Type.Boolean(),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

const name = "^[a-z][a-z0-9-]*$";
// An aggregate named "audit" would collide with the audit.<svc> topics (E7-W-10).
const aggregateName = "^(?!audit$)[a-z][a-z0-9-]*$";
const typeName = "^[a-z][a-z0-9-]*(\\.[a-z0-9-]+)+$";
const revision = { major: Type.Integer({ minimum: 1 }), rev: Type.Integer({ minimum: 1 }) };

const EventType = Type.Object(
  {
    type: Type.String({ pattern: typeName }),
    aggregate: Type.String({ pattern: aggregateName }),
    kind: Type.Enum(["notification", "state"]),
    ...revision,
  },
  { additionalProperties: false },
);

const TypeRef = Type.Object(
  { type: Type.String({ pattern: typeName }), ...revision },
  { additionalProperties: false },
);

const Subscription = Type.Object(
  {
    // `<service>.<subscription>`: the Kafka group id (D-20). The service prefix is checked by defineService.
    subscriber: Type.String({ pattern: "^[a-z][a-z0-9-]*\\.[A-Za-z0-9._-]+$" }),
    topic: Type.String({ minLength: 1 }),
    mode: Type.Union([Type.Literal("inTransaction"), Type.Literal("outsideTransaction")]),
    types: Type.Array(Type.String({ pattern: typeName })),
  },
  { additionalProperties: false },
);

const Events = Type.Object(
  {
    schemaBase: Type.String({ pattern: "^https?://.*[^/]$" }),
    aggregates: Type.Array(Type.String({ pattern: aggregateName }), { uniqueItems: true }),
    types: Type.Array(EventType),
    commands: Type.Array(TypeRef),
    audits: Type.Array(TypeRef),
    subscriptions: Type.Array(Subscription),
    commandTargets: Type.Array(Type.String({ pattern: name })),
    acceptsCommandsFrom: Type.Array(Type.String({ pattern: name })),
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
    calls: Type.Array(Type.String({ pattern: serviceName }), { uniqueItems: true }),
    database: Type.Optional(
      Type.Object(
        { poolMax: Type.Integer({ minimum: 1, maximum: 100 }) },
        { additionalProperties: false },
      ),
    ),
    events: Type.Optional(Events),
    authz: Type.Optional(Authz),
  },
  {
    additionalProperties: false,
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Chassis service declarations, schema version 1",
  },
);

/** The `authz` block of a declarations document (D-10, D-20, D-29). */
export type AuthzDeclaration = Static<typeof Authz>;
/** The `events` block of a declarations document. */
export type EventsDeclaration = Static<typeof Events>;
export type EventTypeDeclaration = Static<typeof EventType>;
export type SubscriptionDeclaration = Static<typeof Subscription>;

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
