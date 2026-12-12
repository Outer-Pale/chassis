import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createOutbound } from "@outer-pale/chassis-core";
import type { Outbound, OutboundSettingsType } from "@outer-pale/chassis-core";
import { FINAL_REFUSAL } from "@outer-pale/chassis-events";
import { openFgaHttp } from "../src/openfga-http.js";
import { validateRelationship, writeRelationship } from "../src/write.js";
import { KEY, MODEL, STORE, problemOf, rig } from "./rig.js";
import type { Rig } from "./rig.js";

const tuple = { user: "user:P", relation: "can_read", object: "sample_example:1" };
const settings = { url: "unused", storeId: STORE, modelId: MODEL };
const unavailable = { status: 503, retryable: true, code: "authz-unavailable" };
const refused = { status: 422, retryable: false, code: "relationship-invalid" };

const rigs: Rig[] = [];
const make = async (): Promise<Rig> => {
  const r = await rig();
  rigs.push(r);
  return r;
};
const servers: Server[] = [];
const outbounds: Outbound[] = [];

afterEach(async () => {
  await Promise.all(rigs.splice(0).map((r) => r.stop()));
  await Promise.all(outbounds.splice(0).map((o) => o.close()));
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

const target = { breaker: { threshold: 0.5, windowMs: 10_000, minimumRps: 2, halfOpenAfterMs: 5_000 }, bulkhead: 32, retries: 0 };

/** An `openfga` target that answers every call with the given status and body text. */
async function answering(answer: { status: number; body: string }): Promise<Outbound> {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(answer.status, { "content-type": "application/json" }).end(answer.body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const s: OutboundSettingsType = { default: target, openfga: target, permissions: target, edgeAuth: target };
  const outbound = createOutbound({
    targets: { openfga: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } },
    settings: s,
    report: () => {},
  });
  outbounds.push(outbound);
  return outbound;
}

describe("relationship refusals: the edges (jit)", () => {
  it("check-paths-400-stays-503: a tuple refusal on check, batchCheck or listObjects is 503 retryable, never 422", async () => {
    const r = await make();
    const http = openFgaHttp({ outbound: r.outbound, storeId: STORE, modelId: MODEL, key: KEY });
    r.fake.failNext(1, "invalid");
    expect(await problemOf(http.check(tuple, "MINIMIZE_LATENCY", 2_000))).toEqual(unavailable);
    r.fake.failNext(1, "invalid");
    expect(await problemOf(http.batchCheck([{ id: "c1", tuple }], "MINIMIZE_LATENCY", 2_000))).toEqual(unavailable);
    r.fake.failNext(1, "invalid");
    expect(await problemOf(http.listObjects("user:P", "can_read", "sample_example", "MINIMIZE_LATENCY", 2_000))).toEqual(unavailable);
  });

  it("message-forms-refused: 'Invalid tuple ' and 'invalid relation: ' messages are 422 final whatever the code", async () => {
    for (const message of ["Invalid tuple 'doc:1#owner@user:*'. Reason: wildcard not allowed", "invalid relation: nodoc#owner"]) {
      const outbound = await answering({ status: 400, body: JSON.stringify({ code: "validation_error", message }) });
      const deps = { outbound, settings, key: KEY };
      const error = await writeRelationship(deps, { op: "grant", tuple }).catch((e: unknown) => e);
      expect(await problemOf(Promise.reject(error))).toEqual(refused);
      expect((error as Record<symbol, unknown>)[FINAL_REFUSAL]).toBe(true);
      expect(await problemOf(validateRelationship(deps, tuple))).toEqual(refused);
    }
  });

  it("other-400s-unavailable: a 400 that is not a tuple refusal, or not JSON, stays 503 retryable on write and validate", async () => {
    const bodies = [
      JSON.stringify({ code: "validation_error", message: "invalid CheckRequest.AuthorizationModelId: value does not match regex" }),
      JSON.stringify({ code: "authorization_model_not_found", message: "Authorization Model '01X' not found" }),
      JSON.stringify({ code: "validation_error", message: "the write failed: Invalid tuple 'x'" }),
      "{not json",
      "",
    ];
    for (const body of bodies) {
      const deps = { outbound: await answering({ status: 400, body }), settings, key: KEY };
      expect(await problemOf(writeRelationship(deps, { op: "grant", tuple }))).toEqual(unavailable);
      expect(await problemOf(validateRelationship(deps, tuple))).toEqual(unavailable);
    }
  });

  it("refusals-do-not-open-breaker: 25 tuple refusals leave the openfga breaker closed", async () => {
    const r = await make();
    const deps = { outbound: r.outbound, settings, key: KEY };
    r.fake.failNext(25, "invalid");
    for (let i = 0; i < 25; i++) expect(await problemOf(validateRelationship(deps, tuple))).toEqual(refused);
    // The next call reaches OpenFGA and succeeds: a 400 is not an upstream failure.
    await writeRelationship(deps, { op: "grant", tuple });
    expect(r.fake.requests()).toHaveLength(26);
  });
});
