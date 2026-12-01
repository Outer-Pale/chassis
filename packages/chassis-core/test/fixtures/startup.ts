// Run with `node --import <register> test/fixtures/startup.ts`.
import { createChassisLogger, flushTelemetry, reportException, runStartupSpan } from "@outer-pale/chassis-core";

const logger = createChassisLogger({ service: "fixture-svc" });

await runStartupSpan(() => {
  logger.info({ event: "fixture.started" }, "starting");
  reportException(logger, new Error("caught during start-up"), { event: "fixture.failure", contextKind: "system" });
});

await flushTelemetry();
