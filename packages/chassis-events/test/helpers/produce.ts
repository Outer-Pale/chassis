import { randomUUID } from "node:crypto";
import { Producer } from "@platformatic/kafka";
import { buildHeaders, toKafkaHeaders } from "../../src/headers.js";
import type { Envelope } from "../../src/envelope.js";

/** An envelope with every required attribute; `overrides` replaces any of them. */
export function makeEnvelope(overrides: Partial<Envelope> & { type: string; tenantid: string }): Envelope {
  const id = overrides.id ?? randomUUID();
  return {
    id,
    source: "sample",
    specversion: "1.0",
    subject: id,
    time: new Date().toISOString(),
    dataschema: `https://schemas.example.test/sample/${overrides.type}/1.json`,
    aggregateversion: 1,
    correlationid: "corr-1",
    authtype: "app_user",
    authid: "u-1",
    authclaims: "{}",
    ...overrides,
  };
}

/** Produce records to a real broker with the chassis header builder (PLAINTEXT; tests only). */
export async function produce(bootstrap: string, topic: string, records: { envelope: Envelope; data?: unknown }[]): Promise<void> {
  const producer = new Producer({ clientId: "consumer-test", bootstrapBrokers: [bootstrap] });
  try {
    await producer.send({
      messages: records.map(({ envelope, data }) => ({
        topic,
        key: Buffer.from(envelope.subject),
        value: Buffer.from(JSON.stringify(data ?? { name: "n" })),
        headers: toKafkaHeaders(buildHeaders(envelope)),
      })),
    });
  } finally {
    await producer.close();
  }
}
