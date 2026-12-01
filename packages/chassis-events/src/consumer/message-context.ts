import type { Envelope } from "../envelope.js";
import { MESSAGE_CONTEXT } from "../context.js";
import type { MessageContext } from "../context.js";
import { parseType } from "../identities.js";

/** What a consumer passes to `db.tx` for one record: the record's tenant (D-24) and the message marker `trx.publish` reads. */
export interface RecordContext {
  readonly caller: { readonly tenant: string };
  readonly [MESSAGE_CONTEXT]: MessageContext;
}

/**
 * The actor of a command record (the consumer has already checked the type names this service's own `cmd.<me>` topic):
 * the same person, with claims exactly `{"via": ce_source}` (P-5, D-23). `ce_source` is stamped by the connector, so the
 * sender's own claims are never passed on as the person's client.
 */
function actorOf(envelope: Envelope): MessageContext["actor"] {
  if (parseType(envelope.type)?.kind === "command") {
    return { type: envelope.authtype, id: envelope.authid, claims: JSON.stringify({ via: envelope.source }) };
  }
  return { type: envelope.authtype, id: envelope.authid, claims: envelope.authclaims };
}

/** The context for one record: tenant from `ce_tenantid`, actor, correlation and cause from its other `ce_*` attributes. */
export function messageContext(envelope: Envelope): RecordContext {
  return {
    caller: { tenant: envelope.tenantid },
    [MESSAGE_CONTEXT]: {
      id: envelope.id,
      correlationId: envelope.correlationid,
      actor: actorOf(envelope),
    },
  };
}
