import type { Kysely } from "kysely";
import { advanceVersion } from "@outer-pale/chassis-db";
import type { ChangeResult, DeleteResult, TxContext, TxExtension, TxState, Trx } from "@outer-pale/chassis-db";
import type { EventsInput } from "@outer-pale/chassis-core";
import { chassisAuditTypes } from "./audit-types.js";
import { envelopeFromContext } from "./context.js";
import { compilePayloadSchema } from "./define-event.js";
import type { DefinedEvent } from "./define-event.js";
import { auditTopic, auditType, ceDataschema, eventTopic } from "./identities.js";
import { insertOutbox } from "./publish.js";

/** The type is not declared by this service's `events(...)`. */
export class UndeclaredEventTypeError extends Error {
  constructor(type: string) {
    super(`event type "${type}" is not declared in events({ types })`);
    this.name = "UndeclaredEventTypeError";
  }
}

/** The payload does not satisfy the declared revision's schema; `problems` names each field. */
export class InvalidEventPayloadError extends Error {
  readonly problems: readonly string[];
  constructor(type: string, rev: number, problems: readonly string[]) {
    super(`payload for ${type} (revision ${rev}) is invalid: ${problems.join("; ")}`);
    this.name = "InvalidEventPayloadError";
    this.problems = problems;
  }
}

/** `trx.publish` was given something that is not the result of this transaction's create, change or delete (E7-W-12). */
export class NotAResultOfThisTransactionError extends Error {
  constructor() {
    super("trx.publish needs the value returned by this transaction's trx.create, trx.change or trx.delete");
    this.name = "NotAResultOfThisTransactionError";
  }
}

/** The event type belongs to another aggregate than the one that changed. */
export class WrongAggregateError extends Error {
  constructor(type: string, declared: string, actual: string) {
    super(`event type "${type}" is for aggregate "${declared}", but the result is for "${actual}"`);
    this.name = "WrongAggregateError";
  }
}

/** A create, change or delete committed with no event (A-6). A programming error: the client sees a 500 with no detail. */
export class ChangeWithoutEventError extends Error {
  constructor(unpublished: readonly { aggregate: string; id: string; op: string }[]) {
    super(`transaction changed without publishing an event: ${unpublished.map((u) => `${u.op} ${u.aggregate} ${u.id}`).join(", ")}`);
    this.name = "ChangeWithoutEventError";
  }
}

/** `trx.audit` was given an action and major that this service does not declare in `audits`. */
export class UndeclaredAuditTypeError extends Error {
  constructor(type: string) {
    super(`audit type "${type}" is not declared in events({ audits })`);
    this.name = "UndeclaredAuditTypeError";
  }
}

/** The audit payload does not satisfy the declared revision's schema; `problems` names each field. */
export class InvalidAuditPayloadError extends Error {
  readonly problems: readonly string[];
  constructor(type: string, rev: number, problems: readonly string[]) {
    super(`payload for ${type} (revision ${rev}) is invalid: ${problems.join("; ")}`);
    this.name = "InvalidAuditPayloadError";
    this.problems = problems;
  }
}

/** What `events(...)` adds to every transaction. */
export interface EventsTrxExtras {
  /**
   * Publish `type` for `result`, in this transaction. The chassis sets the topic, version, tenant, actor, correlation
   * and trace; service code chooses only the type and the payload. A second event for one result takes the next
   * version (OQ-4).
   */
  publish(result: ChangeResult | DeleteResult, type: string, payload: unknown): Promise<void>;
  /**
   * Write an audit record for `<service>.audit.<action>.v<major>` on `audit.<service>`, in this transaction. The
   * actor is the subject; there is no aggregate and no version (E7-W-13).
   */
  audit(action: string, major: number, payload: unknown): Promise<void>;
}

/** The transaction handle of a Db created with `events(...)`. */
export type EventsTrx<DB = unknown> = Trx<DB> & EventsTrxExtras;

export interface EventsOptions {
  readonly service: string;
  /** The base URL the schemas are served from, with no trailing slash. */
  readonly schemaBase: string;
  readonly aggregates: readonly string[];
  readonly types: readonly DefinedEvent[];
  readonly commands?: EventsInput["commands"];
  /** Audit types this service writes, each with its schema. The chassis adds `<service>.audit.discard.v1` itself (D-26). */
  readonly audits?: readonly { readonly type: string; readonly major: number; readonly rev: number; readonly schema: Readonly<Record<string, unknown>> }[];
  readonly commandTargets?: readonly string[];
  readonly subscriptions?: EventsInput["subscriptions"];
  readonly acceptsCommandsFrom?: readonly string[];
}

/** The two things `events(...)` returns: pass `extension` to `createDb` and `declaration` to `defineService({ events })`. */
export interface Events {
  readonly extension: TxExtension;
  readonly declaration: EventsInput;
}

/** Declare this service's events and build the `db.tx` extension that publishes them (D-09). */
export function events(options: EventsOptions): Events {
  const byType = new Map<string, DefinedEvent>();
  for (const def of options.types) {
    if (byType.has(def.type)) throw new Error(`event type "${def.type}" is declared twice`);
    if (!def.type.startsWith(`${options.service}.`)) throw new Error(`event type "${def.type}" must start with "${options.service}."`);
    if (!options.aggregates.includes(def.aggregate)) throw new Error(`event type "${def.type}" names aggregate "${def.aggregate}", which is not in aggregates`);
    byType.set(def.type, def);
  }

  const audits = [...chassisAuditTypes(options.service)];
  for (const a of options.audits ?? []) {
    if (audits.some((d) => d.type === a.type)) throw new Error(`audit type "${a.type}" is declared twice`);
    if (!a.type.startsWith(`${options.service}.audit.`)) throw new Error(`audit type "${a.type}" must start with "${options.service}.audit."`);
    audits.push(a);
  }
  const auditChecks = new Map(audits.map((a) => [a.type, { rev: a.rev, problems: compilePayloadSchema(a.schema).problems }]));

  const extension: TxExtension = {
    name: "events",
    attach(trx: Kysely<any>, ctx: TxContext, state: TxState): Record<string, unknown> {
      // The latest result for each result the caller holds: a second event moves the row to a new version.
      const latest = new Map<ChangeResult | DeleteResult, ChangeResult | DeleteResult>();
      const publish = async (result: ChangeResult | DeleteResult, type: string, payload: unknown): Promise<void> => {
        let current = latest.get(result) ?? result;
        const entry = state.resultOf(current);
        if (entry === undefined) throw new NotAResultOfThisTransactionError();
        const def = byType.get(type);
        if (def === undefined) throw new UndeclaredEventTypeError(type);
        if (def.aggregate !== entry.aggregate) throw new WrongAggregateError(type, def.aggregate, entry.aggregate);
        const problems = def.problems(payload);
        if (problems.length > 0) throw new InvalidEventPayloadError(type, def.rev, problems);
        const columns = envelopeFromContext(ctx, options.service);
        if (entry.published) {
          current = await advanceVersion(trx, state, current);
          latest.set(result, current);
        }
        const now = state.resultOf(current);
        if (now === undefined) throw new NotAResultOfThisTransactionError();
        await insertOutbox(trx, {
          kind: "event",
          topic: eventTopic(options.service, def.aggregate),
          aggregatetype: def.aggregate,
          aggregateid: now.id,
          type,
          payload,
          ce_subject: now.id,
          ce_dataschema: ceDataschema(options.schemaBase, options.service, type, def.rev),
          ce_tenantid: ctx.caller?.tenant as string,
          ce_aggregateversion: now.version,
          ...columns,
        });
        state.markPublished(current);
      };
      const audit = async (action: string, major: number, payload: unknown): Promise<void> => {
        const type = auditType(options.service, action, major);
        const declared = auditChecks.get(type);
        if (declared === undefined) throw new UndeclaredAuditTypeError(type);
        const problems = declared.problems(payload);
        if (problems.length > 0) throw new InvalidAuditPayloadError(type, declared.rev, problems);
        const columns = envelopeFromContext(ctx, options.service);
        await insertOutbox(trx, {
          kind: "audit",
          topic: auditTopic(options.service),
          aggregatetype: null,
          aggregateid: columns.ce_authid,
          type,
          payload,
          ce_subject: columns.ce_authid,
          ce_dataschema: ceDataschema(options.schemaBase, options.service, type, declared.rev),
          ce_tenantid: ctx.caller?.tenant as string,
          ce_aggregateversion: null,
          ...columns,
        });
      };
      return { publish, audit };
    },
    async beforeCommit(_trx, _ctx, state) {
      const unpublished = state.results.filter((r) => !r.published);
      if (unpublished.length > 0) throw new ChangeWithoutEventError(unpublished);
    },
  };

  const declaration: EventsInput = {
    schemaBase: options.schemaBase,
    aggregates: [...options.aggregates],
    types: options.types.map((t) => ({ type: t.type, aggregate: t.aggregate, kind: t.kind, major: t.major, rev: t.rev, schema: t.schema })),
    commands: [...(options.commands ?? [])],
    audits,
    subscriptions: [...(options.subscriptions ?? [])],
    commandTargets: [...(options.commandTargets ?? [])],
    acceptsCommandsFrom: [...(options.acceptsCommandsFrom ?? [])],
  };
  return { extension, declaration };
}
