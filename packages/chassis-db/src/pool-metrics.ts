import { metrics } from "@opentelemetry/api";
import type { ObservableResult, ObservableUpDownCounter } from "@opentelemetry/api";
import type pg from "pg";

/** Connections in the pool by state (OpenTelemetry database semantic conventions; ADR 0018). */
export const CONNECTION_COUNT = "db.client.connection.count";
/** Callers waiting for a connection: the first sign of a database bottleneck (ADR 0018). */
export const PENDING_REQUESTS = "db.client.connection.pending_requests";

const pools = new Map<pg.Pool, string>();
let instruments: { count: ObservableUpDownCounter; pending: ObservableUpDownCounter } | undefined;

function observeCount(result: ObservableResult): void {
  for (const [pool, name] of pools) {
    const pool_name = { "db.client.connection.pool.name": name };
    result.observe(pool.idleCount, { ...pool_name, "db.client.connection.state": "idle" });
    result.observe(pool.totalCount - pool.idleCount, { ...pool_name, "db.client.connection.state": "used" });
  }
}

function observePending(result: ObservableResult): void {
  for (const [pool, name] of pools) result.observe(pool.waitingCount, { "db.client.connection.pool.name": name });
}

/** Reports the pool's connections and waiting callers until the returned function is called. */
export function observePool(pool: pg.Pool, name: string): () => void {
  if (instruments === undefined) {
    const meter = metrics.getMeter("@outer-pale/chassis-db");
    instruments = {
      count: meter.createObservableUpDownCounter(CONNECTION_COUNT, { description: "Connections in the pool, by state", unit: "{connection}" }),
      pending: meter.createObservableUpDownCounter(PENDING_REQUESTS, { description: "Callers waiting for a pooled connection", unit: "{request}" }),
    };
    instruments.count.addCallback(observeCount);
    instruments.pending.addCallback(observePending);
  }
  pools.set(pool, name);
  return () => void pools.delete(pool);
}
