import Type, { type Static } from "typebox";

/**
 * The event envelope: the CloudEvents attributes plus the chassis extension
 * attributes (all lower case, as CloudEvents requires). On Kafka each one
 * travels as a `ce_<name>` header.
 */
export const EnvelopeSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  source: Type.String({ minLength: 1 }),
  type: Type.String({ minLength: 1 }),
  specversion: Type.Literal("1.0"),
  subject: Type.String({ minLength: 1 }),
  time: Type.String({ minLength: 1, format: "date-time" }),
  dataschema: Type.String({ minLength: 1, format: "uri" }),
  tenantid: Type.String({ minLength: 1 }),
  /** Required on an event; a command or audit record carries none (ADR 0012, required per kind). See `readHeaders`. */
  aggregateversion: Type.Optional(Type.Integer({ minimum: 0 })),
  correlationid: Type.String({ minLength: 1 }),
  causationid: Type.Optional(Type.String({ minLength: 1 })),
  traceparent: Type.Optional(Type.String({ minLength: 1 })),
  authtype: Type.String({ minLength: 1 }),
  authid: Type.String({ minLength: 1 }),
  /** JSON object, as a string. */
  authclaims: Type.String(),
});

export type Envelope = Static<typeof EnvelopeSchema>;

/** The CloudEvents JSON object for an envelope and its data. */
export function toCloudEvent(envelope: Envelope, data: unknown): Record<string, unknown> {
  return { ...envelope, datacontenttype: "application/json", data };
}
