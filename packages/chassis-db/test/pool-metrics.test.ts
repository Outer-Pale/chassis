import { metrics } from "@opentelemetry/api";
import type { Attributes, MeterProvider, ObservableResult } from "@opentelemetry/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestPostgres } from "@outer-pale/chassis-testing";
import type { TestPostgres } from "@outer-pale/chassis-testing";
import { createDb } from "../src/index.js";
import { CONNECTION_COUNT, PENDING_REQUESTS } from "../src/pool-metrics.js";

// M25 (ADR 0018): database pool usage is a chassis metric.

type Callback = (result: ObservableResult) => void;
const instruments = new Map<string, { unit?: string; callbacks: Callback[] }>();
metrics.setGlobalMeterProvider({
  getMeter: () => ({
    createObservableUpDownCounter: (name: string, opts?: { unit?: string }) => {
      const i = { unit: opts?.unit, callbacks: [] as Callback[] };
      instruments.set(name, i);
      return { addCallback: (cb: Callback) => void i.callbacks.push(cb), removeCallback: () => {} };
    },
  }),
} as unknown as MeterProvider);

/** One collection of an instrument: each observation as its attributes plus the value. */
function read(name: string): (Attributes & { value: number })[] {
  const seen: (Attributes & { value: number })[] = [];
  for (const cb of instruments.get(name)?.callbacks ?? []) cb({ observe: (value: number, a: Attributes = {}) => void seen.push({ ...a, value }) } as ObservableResult);
  return seen;
}

let pg: TestPostgres;
beforeAll(async () => {
  pg = await startTestPostgres({ services: ["sample"] });
}, 180_000);
afterAll(async () => {
  await pg?.stop();
}, 60_000);

describe("pool usage metrics", () => {
  it("report idle and used connections and waiting callers per pool, and stop at destroy", async () => {
    const db = createDb({
      service: "sample",
      settings: { host: pg.host, port: pg.port, poolMax: 1, connectTimeoutMs: 5000, idleInTransactionTimeoutMs: 20000, defaultStatementTimeoutMs: 10000 },
      password: pg.password,
    });
    expect(instruments.get(CONNECTION_COUNT)?.unit).toBe("{connection}");
    expect(instruments.get(PENDING_REQUESTS)?.unit).toBe("{request}");
    const pool = { "db.client.connection.pool.name": "sample_app" };

    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const first = db.session(() => held);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const second = db.session(async () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(read(CONNECTION_COUNT)).toEqual([
      { ...pool, "db.client.connection.state": "idle", value: 0 },
      { ...pool, "db.client.connection.state": "used", value: 1 },
    ]);
    expect(read(PENDING_REQUESTS)).toEqual([{ ...pool, value: 1 }]);

    release();
    await Promise.all([first, second]);
    expect(read(CONNECTION_COUNT)).toEqual([
      { ...pool, "db.client.connection.state": "idle", value: 1 },
      { ...pool, "db.client.connection.state": "used", value: 0 },
    ]);
    expect(read(PENDING_REQUESTS)).toEqual([{ ...pool, value: 0 }]);

    await db.destroy();
    expect(read(CONNECTION_COUNT)).toEqual([]);
  });
});
