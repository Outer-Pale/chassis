import { metrics } from "@opentelemetry/api";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { HEALTH_PATHS } from "./health.js";

/** The per-route request duration histogram (OpenTelemetry HTTP semantic conventions; ADR 0018). */
export const REQUEST_DURATION = "http.server.request.duration";

/** The semantic-conventions advice for `http.server.request.duration`, in seconds. */
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];

/**
 * Records every response in `http.server.request.duration`, in seconds, with `http.request.method`,
 * `http.response.status_code` and, for a matched route, `http.route` as the route template (never the raw path).
 * A request the client gave up on before the answer (a Kong timeout, say) is recorded with `error.type: aborted` and no
 * status. `/livez` and `/readyz` are left out, so health probes do not swamp a quiet service's rate and latency.
 * The meter comes from the global provider that `@outer-pale/chassis-core/register` starts.
 */
export function installRequestDuration(app: FastifyInstance): void {
  const histogram = metrics.getMeter("@outer-pale/chassis-http").createHistogram(REQUEST_DURATION, {
    description: "Duration of HTTP server requests",
    unit: "s",
    advice: { explicitBucketBoundaries: BUCKETS },
  });
  const routeOf = (request: FastifyRequest) => {
    const route = request.routeOptions.url;
    return route === undefined || request.is404 ? {} : { "http.route": route };
  };
  const skip = (request: FastifyRequest) => HEALTH_PATHS.includes(request.url.split("?")[0] ?? "");
  const started = new WeakMap<FastifyRequest, number>();
  app.addHook("onRequest", async (request) => {
    started.set(request, performance.now());
  });
  app.addHook("onResponse", async (request, reply) => {
    if (skip(request)) return;
    histogram.record(reply.elapsedTime / 1000, {
      "http.request.method": request.method,
      "http.response.status_code": reply.statusCode,
      ...routeOf(request),
    });
  });
  app.addHook("onRequestAbort", async (request) => {
    if (skip(request)) return;
    histogram.record((performance.now() - (started.get(request) ?? performance.now())) / 1000, { "http.request.method": request.method, "error.type": "aborted", ...routeOf(request) });
  });
}
