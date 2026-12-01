/** The version of the chassis this package belongs to. */
export const chassisVersion = "0.0.0";

export { DeclarationsV1 } from "./declarations/schema.js";
export { ConfigError, loadConfig, loadConfigOrExit } from "./config/load.js";
export type { ConfigSource, ExitHooks, LoadConfigOptions, LoadedConfig } from "./config/load.js";
export { describeConfig } from "./config/describe.js";
