import type { Lifecycle } from "@outer-pale/chassis-core";
import type { FastifyInstance } from "fastify";

/** The two health paths. They need no token and are not route declarations (REQ-3.11, D-12). */
export const HEALTH_PATHS: readonly string[] = ["/livez", "/readyz"];

/**
 * `/livez` answers 200 while the process runs, drain included. `/readyz` answers 200
 * only while the service is ready and not draining, else 503; it checks nothing else.
 */
export function registerHealth(app: FastifyInstance, lifecycle: Lifecycle): void {
  app.get("/livez", () => ({ status: "alive" }));
  app.get("/readyz", (_request, reply) => {
    const ready = lifecycle.ready && !lifecycle.draining;
    return reply.code(ready ? 200 : 503).send({ status: ready ? "ready" : "not ready" });
  });
}
