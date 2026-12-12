// Skeleton review 03-06: a consumer that ends and is restarted by startEvents must stop the ended subscription's retrier.
// Needs Docker (Postgres 18 and Kafka testcontainers).
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLifecycle } from "@outer-pale/chassis-core";
import { createDb, migrate } from "@outer-pale/chassis-db";
import type { Db } from "@outer-pale/chassis-db";
import { startTestKafka, startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestKafka, TestPostgres } from "@outer-pale/chassis-testing";
import { startEventsWith } from "../src/runtime.js";
import { subscribeWith } from "../src/consumer/subscribe.js";
import { manualClock } from "./helpers/clock.js";
import { makeEnvelope, produce } from "./helpers/produce.js";

let pg: TestPostgres;
let kafka: TestKafka;
let db: Db;
let dir: string;
let schemasDir: string;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function waitFor(what: string, check: () => Promise<boolean> | boolean, timeoutMs = 90_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

beforeAll(async () => {
  [pg, kafka] = await Promise.all([startTestPostgres({ services: ["sample"] }), startTestKafka()]);
  dir = mkdtempSync(join(tmpdir(), "restart-retrier-"));
  schemasDir = mkdtempSync(join(tmpdir(), "restart-retrier-schemas-"));
  mkdirSync(join(dir, "migrations"));
  const settings = { host: pg.host, port: pg.port, poolMax: 5, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 };
  await migrate({ service: "sample", settings, password: pg.password, serviceDir: dir });
  db = createDb({ service: "sample", settings, password: pg.password });
}, 300_000);

afterAll(async () => {
  await db?.destroy();
  await Promise.all([pg?.stop(), kafka?.stop()]);
  for (const d of [dir, schemasDir]) if (d) rmSync(d, { recursive: true, force: true });
}, 120_000);

describe("a restarted consumer", () => {
  it("restart-stops-retrier: after a restart one retrier works the parked key, so one wait runs the handler once", async () => {
    const topic = "ev.sample.w1";
    const type = "sample.w1.created.v1";
    const subscriber = "sample.w1";
    mkdirSync(join(schemasDir, type));
    writeFileSync(join(schemasDir, type, "1.json"), JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" }));
    await kafka.createTopic(topic, 1);
    const clock = manualClock();
    let handlerRuns = 0;
    let started = 0;
    let endOnce = true;
    const logs: string[] = [];
    const running = startEventsWith(
      {
        service: "sample",
        db,
        lifecycle: createLifecycle(),
        settings: { brokers: [kafka.bootstrap] },
        logger: { warn: (m) => void logs.push(m), error: (m) => void logs.push(m) },
        subscriptions: [
          {
            subscriber,
            topics: [topic],
            retryDelayMs: 50,
            retries: { clock, random: () => 0.5 },
            handlers: [{ topic, type, schemas: schemasDir, handle: async () => { handlerRuns += 1; throw new Error("poison"); } }],
          },
        ],
      },
      {
        plaintext: true,
        reconnectDelayMs: () => 5,
        // The real subscribe, with one fault: the first offset commit throws, which ends the loop the way a stream error
        // does ("consumer loop ended"). startEvents then starts a fresh subscription (runtime.ts supervise).
        subscribe: (options) => {
          started += 1;
          return subscribeWith(options, {
            onAfterDbCommit: () => {
              if (endOnce) {
                endOnce = false;
                throw new Error("stream error");
              }
            },
          });
        },
      },
    );
    try {
      const q = (text: string): Promise<string> => pg.admin(text, "sample");
      await produce(kafka.bootstrap, topic, [{ envelope: makeEnvelope({ type, tenantid: randomUUID(), subject: "A" }) }]);
      await waitFor("the record to be parked", async () => Number(await q(`select count(*) from chassis_parked where subscriber = '${subscriber}'`)) === 1);
      await waitFor("the restart", () => started === 2);
      expect(logs).toContain("consumer loop ended");
      expect(logs).toContain("consumer ended; restarting");
      // Only the restarted consumer's retrier holds a timer for the key.
      await waitFor("the restarted consumer's timer", () => clock.pending() >= 1, 30_000);
      await sleep(1000);
      expect(clock.pending()).toBe(1);
      expect(handlerRuns).toBe(1);
      clock.advance(1000);
      await waitFor("the retry to run", async () => Number(await q(`select attempts from chassis_parked where subscriber = '${subscriber}'`)) === 2, 30_000);
      await sleep(1000);
      expect(handlerRuns).toBe(2);
    } finally {
      await running.stop();
    }
  }, 240_000);
});
