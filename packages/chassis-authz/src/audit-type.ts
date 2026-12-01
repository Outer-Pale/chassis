import Type from "typebox";
import { auditType } from "@outer-pale/chassis-events";

/** The audit action of a refused check. One-way: `<svc>.audit.refusal.v1` is permanent once a record carries it (D-11, M0025). */
export const REFUSAL_ACTION = "refusal";

/**
 * The payload of `<svc>.audit.refusal.v1`: the relation asked for, the object as `<type>:<id>`, and why it was refused.
 * Ids only, never row data (T-05-28). Not closed with `additionalProperties: false`: ADR 0025 keeps a type open to
 * additive revisions, and the declarations export refuses a closed top level.
 */
export const RefusalAuditSchema = Type.Object({
  action: Type.String(),
  object: Type.String(),
  reason: Type.String(),
});

/** One audit type as `events({ audits })` takes it. */
export interface RefusalAuditType {
  readonly type: string;
  readonly major: number;
  readonly rev: number;
  readonly schema: Readonly<Record<string, unknown>>;
}

/** `<service>.audit.refusal.v1`, declared by every service that registers `authz()`, as `events(...)` declares the discard type. */
export function refusalAuditType(service: string): RefusalAuditType {
  return {
    type: auditType(service, REFUSAL_ACTION, 1),
    major: 1,
    rev: 1,
    schema: { $schema: "https://json-schema.org/draft/2020-12/schema", ...(JSON.parse(JSON.stringify(RefusalAuditSchema)) as Record<string, unknown>) },
  };
}
