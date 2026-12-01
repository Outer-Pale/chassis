// Run with `node test/fixtures/throw.ts` (type stripping, no build step for the fixture itself).
import { createChassisLogger, installReporter } from "@outer-pale/chassis-core";

const logger = createChassisLogger({ service: "fixture", version: "0.0.0" });
installReporter(logger);

if (process.argv[2] === "reject") {
  void Promise.reject(new Error("fixture rejection"));
} else {
  throw new Error("fixture failure");
}
