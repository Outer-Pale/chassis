import type { TSchema } from "typebox";
import * as Schema from "typebox/schema";
import { parseType } from "./identities.js";

/** What an event type needs to be declared (D-09). `kind` is required: the compiler refuses a definition without it. */
export interface EventDefinition {
  /** `<service>.<aggregate>.<verb>.v<major>`. */
  readonly type: string;
  readonly aggregate: string;
  /** `notification` carries what happened; `state` carries the new state of the aggregate. */
  readonly kind: "notification" | "state";
  readonly major: number;
  /** The revision of the payload schema, 1 or more. */
  readonly rev: number;
  /** The payload schema: a TypeBox schema or any JSON Schema 2020-12 object. */
  readonly schema: TSchema | Readonly<Record<string, unknown>>;
}

/** A declared event type with its revision schema (as JSON) and a payload checker. */
export interface DefinedEvent {
  readonly type: string;
  readonly aggregate: string;
  readonly kind: "notification" | "state";
  readonly major: number;
  readonly rev: number;
  /** The JSON form of the schema, with `$schema` set to 2020-12. This is what is written to `schemas/<type>/<rev>.json`. */
  readonly schema: Readonly<Record<string, unknown>>;
  /** The reasons `payload` does not satisfy the schema, one line each; empty when it does. */
  problems(payload: unknown): string[];
}

const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";

/** A compiled payload schema: its JSON form (with `$schema` set to 2020-12) and a checker. Internal to the package. */
export function compilePayloadSchema(schema: TSchema | Readonly<Record<string, unknown>>): {
  schema: Readonly<Record<string, unknown>>;
  problems(payload: unknown): string[];
} {
  // A TypeBox schema is plain JSON Schema once its symbol keys are dropped.
  const json = { $schema: DRAFT_2020_12, ...(JSON.parse(JSON.stringify(schema)) as Record<string, unknown>) };
  const check = Schema.Compile(json);
  return {
    schema: json,
    problems(payload) {
      const [ok, errors] = check.Errors(payload);
      if (ok) return [];
      return errors.map((e) => `${e.instancePath === "" ? "/" : e.instancePath}: ${e.message}`);
    },
  };
}

/** Declare one event type. Throws when the type is not an event type of the named aggregate and major version. */
export function defineEvent(definition: EventDefinition): DefinedEvent {
  const parsed = parseType(definition.type);
  if (parsed?.kind !== "event") throw new Error(`"${definition.type}" is not an event type (<service>.<aggregate>.<verb>.v<major>)`);
  if (parsed.aggregate !== definition.aggregate) {
    throw new Error(`event type "${definition.type}" names aggregate "${parsed.aggregate}", not "${definition.aggregate}"`);
  }
  if (parsed.major !== definition.major) {
    throw new Error(`event type "${definition.type}" ends in v${parsed.major}, but major is ${definition.major}`);
  }
  if (!Number.isInteger(definition.rev) || definition.rev < 1) throw new Error(`rev must be an integer of 1 or more, got ${definition.rev}`);
  const compiled = compilePayloadSchema(definition.schema);
  return {
    type: definition.type,
    aggregate: definition.aggregate,
    kind: definition.kind,
    major: definition.major,
    rev: definition.rev,
    schema: compiled.schema,
    problems: compiled.problems,
  };
}
