import type { Lifecycle } from "@outer-pale/chassis-core";
import type { FastifyInstance } from "fastify";

/** The two health paths. They need no token and are not route declarations (REQ-3.11, D-12). */
export const HEALTH_PATHS: readonly string[] = ["/livez", "/readyz"];

/** The longest `/readyz` waits for one readiness check; a slower check counts as failing. */
const CHECK_BOUND_MS = 1000;

/** Runs one check within the bound. Returns the check's name when it fails, rejects or is too slow, else undefined. */
async function failing(name: string, check: () => Promise<true | string>): Promise<string | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("readiness check timed out")), CHECK_BOUND_MS);
    });
    return (await Promise.race([check(), timeout])) === true ? undefined : name;
  } catch {
    return name;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `/livez` answers 200 while the process runs, drain included. `/readyz` answers 503 while the service is not
 * ready or is draining; otherwise it runs every readiness check on the lifecycle and answers 200, or 503 with
 * the names (only the names) of the checks that failed. A failing informational check (Kafka, R-6) is listed under
 * `informational` and never changes the status code.
 */
export function registerHealth(app: FastifyInstance, lifecycle: Lifecycle): void {
  app.get("/livez", () => ({ status: "alive" }));
  app.get("/readyz", async (_request, reply) => {
    if (!lifecycle.ready || lifecycle.draining) return reply.code(503).send({ status: "not ready" });
    const checks = lifecycle.readinessChecks();
    const results = await Promise.all(checks.map((c) => failing(c.name, c.check)));
    const names = checks.filter((c, i) => results[i] !== undefined && !c.informational).map((c) => c.name);
    if (names.length > 0) return reply.code(503).send({ status: "not ready", failing: names });
    const degraded = checks.filter((c, i) => results[i] !== undefined && c.informational).map((c) => c.name);
    return reply.code(200).send(degraded.length > 0 ? { status: "ready", informational: degraded } : { status: "ready" });
  });
}
