import { metrics } from "@opentelemetry/api";
import type { ObservableResult } from "@opentelemetry/api";
import type { Db } from "@outer-pale/chassis-db";

/** The parked-keys gauge (RESEARCH OQ-10; name kept by 06-03, listed in docs/metrics.md). */
export const PARKED_GAUGE = "chassis.events.parked";

/**
 * Observes how many keys this subscriber has parked, on every collection: `chassis.events.parked`, attribute
 * `subscriber`. A key with any number of parked records counts once. A reading that cannot be taken is skipped.
 * Returns the function that stops observing.
 */
export function observeParked(db: Db, subscriber: string): () => void {
  const gauge = metrics.getMeter("@outer-pale/chassis-events").createObservableGauge(PARKED_GAUGE, {
    description: "Keys with at least one parked record, per subscriber",
    unit: "{key}",
  });
  const callback = async (result: ObservableResult): Promise<void> => {
    try {
      const r = await db.pool.query<{ n: number }>("select count(distinct partition_key)::int as n from chassis_parked where subscriber = $1", [subscriber]);
      result.observe(r.rows[0]?.n ?? 0, { subscriber });
    } catch {
      // The database is not answering; this collection has no reading for the gauge.
    }
  };
  gauge.addCallback(callback);
  return () => gauge.removeCallback(callback);
}
