import Type from "typebox";
import { compilePayloadSchema } from "./define-event.js";
import { auditType } from "./identities.js";

/**
 * The payload of `<svc>.audit.discard.v1`: the parked message an operator discarded (D-26). The chassis writes it
 * in `chassis events discard`; every service that uses `events(...)` declares the type, so the schema is exported
 * under the service's own name.
 */
export const DiscardAuditSchema = Type.Object({
  subscriber: Type.String(),
  partitionKey: Type.String(),
  topic: Type.String(),
  kafkaPartition: Type.Integer(),
  kafkaOffset: Type.Integer(),
  ceId: Type.String(),
  reason: Type.Optional(Type.String()),
});

/** The audit action of the discard record. One-way: a `ce_type` is permanent once an audit record carries it. */
export const DISCARD_ACTION = "discard";

/** One audit type as `events(...)` declares it: identity, revision and the JSON schema. */
export interface DeclaredAudit {
  readonly type: string;
  readonly major: number;
  readonly rev: number;
  readonly schema: Readonly<Record<string, unknown>>;
}

/** The audit types the chassis declares for every service. */
export function chassisAuditTypes(service: string): DeclaredAudit[] {
  const { schema } = compilePayloadSchema(DiscardAuditSchema);
  return [{ type: auditType(service, DISCARD_ACTION, 1), major: 1, rev: 1, schema }];
}
