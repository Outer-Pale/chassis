import type { Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { MAX_PAYLOAD_BYTES, PayloadTooLargeError } from "../src/index.js";
import { insertOutbox } from "../src/publish.js";
import type { OutboxRow } from "../src/publish.js";

// Skeleton review 03-08: the limit is the payload's JSON as UTF-8 bytes (Kafka counts bytes), refused before any insert.

/** A stand-in transaction that records what would be inserted. */
function fakeTrx(): { trx: Kysely<any>; inserted: unknown[] } {
  const inserted: unknown[] = [];
  const trx = {
    insertInto: () => ({
      values: (v: unknown) => ({
        execute: async () => void inserted.push(v),
      }),
    }),
  } as unknown as Kysely<any>;
  return { trx, inserted };
}

const row = (payload: unknown): OutboxRow => ({ type: "sample.example.created.v1", payload }) as unknown as OutboxRow;

describe("the outbox payload limit counts UTF-8 bytes", () => {
  it("refuses a multi-byte payload under the limit in characters but over it in bytes, and accepts one exactly at it", async () => {
    // {"name":"…"} is 11 bytes around the value; é is 2 bytes in UTF-8.
    const over = { name: "é".repeat(300_000) }; // 300,011 characters, 600,011 bytes
    expect(JSON.stringify(over).length).toBeLessThan(MAX_PAYLOAD_BYTES);
    const a = fakeTrx();
    const err = await insertOutbox(a.trx, row(over)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PayloadTooLargeError);
    expect((err as PayloadTooLargeError).bytes).toBe(600_011);
    expect((err as PayloadTooLargeError).type).toBe("sample.example.created.v1");
    expect(a.inserted).toEqual([]);

    const exact = { name: "é".repeat(299_994) + "x" }; // 11 + 599,988 + 1 = 600,000 bytes
    expect(Buffer.byteLength(JSON.stringify(exact), "utf8")).toBe(MAX_PAYLOAD_BYTES);
    const b = fakeTrx();
    await insertOutbox(b.trx, row(exact));
    expect(b.inserted).toHaveLength(1);
  });
});
