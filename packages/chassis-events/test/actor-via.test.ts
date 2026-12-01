import { describe, expect, it } from "vitest";
import { ON_BEHALF_OF, envelopeFromContext } from "../src/context.js";
import { messageContext } from "../src/consumer/message-context.js";
import { makeEnvelope } from "./helpers/produce.js";

const PERSON = "6f1c2d3e-0000-4000-8000-000000000001";
const TENANT = "6f1c2d3e-0000-4000-8000-0000000000aa";

/** The envelope columns `permissions` writes for a grant that arrived on `cmd.permissions` from `sample`. */
function outboxPath(): ReturnType<typeof envelopeFromContext> {
  const command = makeEnvelope({
    type: "permissions.grant.v1",
    tenantid: TENANT,
    source: "sample",
    authtype: "app_user",
    authid: PERSON,
    authclaims: JSON.stringify({ client_id: "sample-web" }),
  });
  return envelopeFromContext(messageContext(command), "permissions");
}

/** The envelope columns a service writes for a call it makes for the same person, on a route taking `onBehalfOf`. */
function directPath(): ReturnType<typeof envelopeFromContext> {
  return envelopeFromContext(
    { caller: { sub: "svc:sample", client_id: "svc:sample", tenant: TENANT }, [ON_BEHALF_OF]: { id: PERSON, via: "sample" } },
    "permissions",
  );
}

describe("actor-via", () => {
  it("direct and outbox envelopes match", () => {
    const direct = directPath();
    const outbox = outboxPath();
    expect(direct.ce_authtype).toBe("app_user");
    expect(direct.ce_authid).toBe(PERSON);
    expect(direct.ce_authclaims).toBe('{"via":"sample"}');
    expect(outbox.ce_authtype).toBe(direct.ce_authtype);
    expect(outbox.ce_authid).toBe(direct.ce_authid);
    expect(outbox.ce_authclaims).toBe(direct.ce_authclaims);
  });

  it("a request with no override keeps the client_id claim (R-14)", () => {
    const cols = envelopeFromContext({ caller: { sub: PERSON, client_id: "sample-web", tenant: TENANT } }, "sample");
    expect(cols).toMatchObject({ ce_authtype: "app_user", ce_authid: PERSON, ce_authclaims: '{"client_id":"sample-web"}' });
  });

  it("the command's own claims are never passed on", () => {
    expect(outboxPath().ce_authclaims).not.toContain("sample-web");
  });

  it("an event record keeps its own claims", () => {
    const event = makeEnvelope({ type: "sample.example.created.v1", tenantid: TENANT, authclaims: '{"client_id":"sample-web"}' });
    expect(envelopeFromContext(messageContext(event), "sample").ce_authclaims).toBe('{"client_id":"sample-web"}');
  });
});
