import { metrics } from "@opentelemetry/api";
import type { FastifyInstance } from "fastify";

/** The per-route request duration histogram (OpenTelemetry HTTP semantic conventions; ADR 0018). */
export const REQUEST_DURATION = "http.server.request.duration";

/** The semantic-conventions advice for `http.server.request.duration`, in seconds. */
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];

/**
 * Records every response in `http.server.request.duration`, in seconds, with `http.request.method`,
 * `http.response.status_code` and, for a matched route, `http.route` as the route template (never the raw path).
 * The meter comes from the global provider that `@outer-pale/chassis-core/register` starts.
 */
export function installRequestDuration(app: FastifyInstance): void {
  const histogram = metrics.getMeter("@outer-pale/chassis-http").createHistogram(REQUEST_DURATION, {
    description: "Duration of HTTP server requests",
    unit: "s",
    advice: { explicitBucketBoundaries: BUCKETS },
  });
  app.addHook("onResponse", async (request, reply) => {
    const route = request.routeOptions.url;
    histogram.record(reply.elapsedTime / 1000, {
      "http.request.method": request.method,
      "http.response.status_code": reply.statusCode,
      ...(route === undefined || request.is404 ? {} : { "http.route": route }),
    });
  });
}
