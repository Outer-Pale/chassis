/** The version of the chassis this package belongs to. */
export const chassisVersion = "0.1.0";

export { DeclarationsV1 } from "./declarations/schema.js";
export { ConfigError, loadConfig, loadConfigOrExit } from "./config/load.js";
export type { ConfigSource, ExitHooks, LoadConfigOptions, LoadedConfig } from "./config/load.js";
export { describeConfig } from "./config/describe.js";
export { createChassisLogger, shapeLine } from "./log/logger.js";
export type { ChassisLogger, ChassisLoggerOptions } from "./log/logger.js";
export { fingerprint, installReporter, reportException } from "./report/reporter.js";
export type { ContextKind, InstallReporterOptions, ReportOptions } from "./report/reporter.js";
export { flushTelemetry } from "./telemetry/shutdown.js";
export { STARTUP_SPAN_NAME, runStartupSpan } from "./telemetry/startup-span.js";
