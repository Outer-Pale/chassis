import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as Schema from "typebox/schema";
import { toCloudEvent, type Envelope } from "../src/envelope.js";
import { buildHeaders, readHeaders, toKafkaHeaders } from "../src/headers.js";

const officialSchema = JSON.parse(
  readFileSync(new URL("./fixtures/cloudevents.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

const sampleEnvelope: Envelope = {
  id: "0194f4a0-7c1e-7000-8000-000000000001",
  source: "sample",
  type: "sample.example.created.v1",
  specversion: "1.0",
  subject: "0194f4a0-7c1e-7000-8000-0000000000aa",
  time: "2026-12-01T10:00:00.000Z",
  dataschema: "https://outer-pale.github.io/set-piece-project/sample/sample.example.created.v1/1.json",
  tenantid: "t1",
  aggregateversion: 1,
  correlationid: "c-1",
  authtype: "app_user",
  authid: "user-1",
  authclaims: '{"client_id":"web"}',
};

describe("envelope", () => {
  it("envelope-matches-cloudevents-schema", () => {
    const check = Schema.Compile(officialSchema);
    const event = toCloudEvent(sampleEnvelope, { name: "x" });
    expect(check.Check(event)).toBe(true);
    expect(check.Check({ ...event, specversion: 1 })).toBe(false);
    const { id: _id, ...withoutId } = event;
    expect(check.Check(withoutId)).toBe(false);
  });
});

describe("headers", () => {
  it("headers round-trip", () => {
    const record = buildHeaders(sampleEnvelope);
    expect(record["content-type"]).toBe("application/json");
    expect(record.ce_id).toBe(sampleEnvelope.id);
    expect(record.ce_aggregateversion).toBe("1");
    const read = readHeaders(toKafkaHeaders(record));
    expect(read).toEqual({ ok: true, envelope: sampleEnvelope });
  });

  it("headers: optional attributes are absent when unset, and read back when set", () => {
    expect(buildHeaders(sampleEnvelope)).not.toHaveProperty("ce_causationid");
    expect(buildHeaders(sampleEnvelope)).not.toHaveProperty("ce_traceparent");
    const full: Envelope = { ...sampleEnvelope, causationid: "e-0", traceparent: "00-aaaa-bbbb-01" };
    const record = buildHeaders(full);
    expect(record.ce_causationid).toBe("e-0");
    expect(readHeaders(toKafkaHeaders(record))).toEqual({ ok: true, envelope: full });
  });

  it("headers: a missing ce_id is a typed failure that names it", () => {
    const record = buildHeaders(sampleEnvelope);
    delete (record as Record<string, string>).ce_id;
    delete (record as Record<string, string>).ce_tenantid;
    const read = readHeaders(toKafkaHeaders(record));
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.missing.sort()).toEqual(["ce_id", "ce_tenantid"]);
  });

  it("headers: ce_aggregateversion is a number, and a non-number is invalid, not missing", () => {
    const read = readHeaders(toKafkaHeaders({ ...buildHeaders(sampleEnvelope), ce_aggregateversion: "abc" }));
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.missing).toEqual([]);
      expect(read.invalid).toEqual(["ce_aggregateversion"]);
    }
    const ok = readHeaders(toKafkaHeaders(buildHeaders({ ...sampleEnvelope, aggregateversion: 12 })));
    expect(ok.ok && ok.envelope.aggregateversion).toBe(12);
  });

  it("headers: a header with no value (Debezium's null column, delivered as undefined or null) is absent", () => {
    const map = new Map<Buffer, Buffer | null | undefined>(toKafkaHeaders(buildHeaders(sampleEnvelope)));
    map.set(Buffer.from("ce_causationid"), undefined);
    map.set(Buffer.from("ce_traceparent"), null);
    expect(readHeaders(map)).toEqual({ ok: true, envelope: sampleEnvelope });
  });

  it("headers: aggregateversion is required on an event topic only (ADR 0012, required per kind)", () => {
    const { aggregateversion: _v, ...command } = sampleEnvelope;
    // Buffer keys compare by identity, so the header is left out of the map and added with no value.
    const { ce_aggregateversion: _h, ...rest } = buildHeaders(sampleEnvelope);
    const map = new Map<Buffer, Buffer | null | undefined>(toKafkaHeaders(rest));
    map.set(Buffer.from("ce_aggregateversion"), undefined);
    expect(readHeaders(map, "cmd.permissions")).toEqual({ ok: true, envelope: command });
    expect(readHeaders(map, "audit.sample")).toEqual({ ok: true, envelope: command });
    expect(readHeaders(map, "ev.sample.example")).toEqual({ ok: false, missing: ["ce_aggregateversion"], invalid: [] });
    expect(readHeaders(map)).toEqual({ ok: false, missing: ["ce_aggregateversion"], invalid: [] });
  });

  it("headers: unrelated headers are ignored", () => {
    const map = toKafkaHeaders({ ...buildHeaders(sampleEnvelope), "x-other": "1" });
    expect(readHeaders(map).ok).toBe(true);
  });
});
