// Run with `node test/fixtures/svc/main.ts`. Env FIXTURE_CONFIG picks the config file;
// FIXTURE_WORK_MS holds that much registered work; FIXTURE_NEVER=1 registers work that never ends.
import Type from "typebox";
import { defineService, registerDrainer } from "@outer-pale/chassis-core";

const here = new URL(".", import.meta.url).pathname;

export const service = defineService({
  name: "sample",
  config: {
    schema: Type.Object({
      http: Type.Object({ port: Type.Integer({ default: 8080 }) }),
      greeting: Type.String(),
      region: Type.String(),
      limit: Type.Integer({ minimum: 1 }),
    }),
    file: process.env["FIXTURE_CONFIG"] ?? `${here}config.yaml`,
  },
  uses: [],
  http: {
    routes: [
      { method: "GET", path: "/v1/examples/{id}", auth: "internal", callers: "person", idempotent: true },
    ],
  },
});

const { logger, lifecycle } = await service.start();

const work = Number(process.env["FIXTURE_WORK_MS"] ?? 0);
if (work > 0) {
  registerDrainer(
    () =>
      new Promise<void>((resolve) =>
        setTimeout(() => {
          logger.info({ event: "fixture.work.done" }, "work finished");
          resolve();
        }, work),
      ),
  );
}
if (process.env["FIXTURE_NEVER"] === "1") registerDrainer(() => new Promise<void>(() => undefined));
lifecycle.markReady();
logger.info({ event: "fixture.ready" }, "ready");
setInterval(() => undefined, 1 << 30); // keep the process alive like a server would
