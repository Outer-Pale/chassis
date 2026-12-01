import { randomUUID } from "node:crypto";
import { context, isSpanContextValid, trace } from "@opentelemetry/api";
import { SYSTEM_CONTEXT } from "@outer-pale/chassis-db";

/** Set on a transaction context by a consumer: the record being handled (D-12). */
export const MESSAGE_CONTEXT = Symbol.for("chassis.message");

/**
 * Set on a request by chassis-http (05-07) when a service calls a route that accepts `onBehalfOf`: the person the call is
 * for and the calling service. Read here by name, so chassis-events does not import chassis-http.
 */
export const ON_BEHALF_OF = Symbol.for("chassis.onBehalfOf");

/** The incoming message a handler runs for. `actor` is the incoming record's `ce_authtype` and `ce_authid`. */
export interface MessageContext {
  /** The incoming `ce_id`; it becomes `ce_causationid` on whatever the handler publishes. */
  readonly id: string;
  readonly correlationId: string;
  readonly actor: { readonly type: string; readonly id: string; readonly claims?: string };
}

/** The envelope columns the chassis fills from the context; service code never sets them. */
export interface ContextColumns {
  readonly ce_authtype: string;
  readonly ce_authid: string;
  readonly ce_authclaims: string;
  readonly ce_correlationid: string;
  readonly ce_causationid: string | null;
  readonly ce_traceparent: string | null;
}

/** The context has no verified caller, message or system marker, so there is no actor to record. */
export class NoActorError extends Error {
  constructor() {
    super("cannot publish: the context has no verified caller (ctx.caller.sub), message context or system context");
    this.name = "NoActorError";
  }
}

interface RequestLike {
  readonly caller?: { readonly sub?: unknown; readonly client_id?: unknown };
  readonly id?: unknown;
  readonly correlationId?: unknown;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** `00-<trace id>-<span id>-<flags>` for the active span, or null when there is none. */
function activeTraceparent(): string | null {
  const sc = trace.getSpan(context.active())?.spanContext();
  if (sc === undefined || !isSpanContextValid(sc)) return null;
  return `00-${sc.traceId}-${sc.spanId}-${(sc.traceFlags & 0xff).toString(16).padStart(2, "0")}`;
}

/**
 * The actor, correlation, cause and trace of the transaction's context (R-14, D-12), in this order: a system context
 * (`migrateData`) is the service itself; a message context is the incoming actor, caused by the incoming record; a
 * request context is the verified caller. Nothing here is read from service code.
 */
export function envelopeFromContext(ctx: object, service: string): ContextColumns {
  const bag = ctx as Record<symbol, unknown> & RequestLike;
  const traceparent = activeTraceparent();
  const system = bag[SYSTEM_CONTEXT] as { service?: string } | undefined;
  if (system !== undefined) {
    return {
      ce_authtype: "service_account",
      ce_authid: `svc:${system.service ?? service}`,
      ce_authclaims: "{}",
      ce_correlationid: str(bag.correlationId) ?? str(bag.id) ?? randomUUID(),
      ce_causationid: null,
      ce_traceparent: traceparent,
    };
  }
  const message = bag[MESSAGE_CONTEXT] as MessageContext | undefined;
  if (message !== undefined) {
    return {
      ce_authtype: message.actor.type,
      ce_authid: message.actor.id,
      ce_authclaims: message.actor.claims ?? "{}",
      ce_correlationid: message.correlationId,
      ce_causationid: message.id,
      ce_traceparent: traceparent,
    };
  }
  // D-23: a service's call made for a person: the person is the actor, the service is recorded as `via`.
  const onBehalfOf = bag[ON_BEHALF_OF] as { id?: unknown; via?: unknown } | undefined;
  const person = str(onBehalfOf?.id);
  const via = str(onBehalfOf?.via);
  if (person !== undefined && via !== undefined) {
    return {
      ce_authtype: "app_user",
      ce_authid: person,
      ce_authclaims: JSON.stringify({ via }),
      ce_correlationid: str(bag.correlationId) ?? str(bag.id) ?? randomUUID(),
      ce_causationid: null,
      ce_traceparent: traceparent,
    };
  }
  const sub = str(bag.caller?.sub);
  if (sub === undefined) throw new NoActorError();
  const clientId = str(bag.caller?.client_id);
  return {
    ce_authtype: "app_user",
    ce_authid: sub,
    ce_authclaims: clientId === undefined ? "{}" : JSON.stringify({ client_id: clientId }),
    ce_correlationid: str(bag.correlationId) ?? str(bag.id) ?? randomUUID(),
    ce_causationid: null,
    ce_traceparent: traceparent,
  };
}
