import type { Envelope } from "../envelope.js";
import { MESSAGE_CONTEXT } from "../context.js";
import type { MessageContext } from "../context.js";

/** What a consumer passes to `db.tx` for one record: the record's tenant (D-24) and the message marker `trx.publish` reads. */
export interface RecordContext {
  readonly caller: { readonly tenant: string };
  readonly [MESSAGE_CONTEXT]: MessageContext;
}

/** The context for one record: tenant from `ce_tenantid`, actor, correlation and cause from its other `ce_*` attributes. */
export function messageContext(envelope: Envelope): RecordContext {
  return {
    caller: { tenant: envelope.tenantid },
    [MESSAGE_CONTEXT]: {
      id: envelope.id,
      correlationId: envelope.correlationid,
      actor: { type: envelope.authtype, id: envelope.authid, claims: envelope.authclaims },
    },
  };
}
