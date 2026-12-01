import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as Schema from "typebox/schema";
import { toCloudEvent, type Envelope } from "../src/envelope.js";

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
