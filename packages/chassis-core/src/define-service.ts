import type { TObject } from "typebox";
import { describeConfig } from "./config/describe.js";
import { ConfigError, loadConfig, type LoadConfigOptions, type LoadedConfig } from "./config/load.js";
import type { DeclarationsV1 } from "./declarations/schema.js";
import { installDrain } from "./lifecycle/drain.js";
import { lifecycle, type Lifecycle } from "./lifecycle/state.js";
import { createChassisLogger, type ChassisLogger } from "./log/logger.js";
import { installReporter } from "./report/reporter.js";
import { runStartupSpan } from "./telemetry/startup-span.js";
import { chassisVersion } from "./version.js";

/** One declared route. The Fastify routes themselves come from chassis-http. */
export type RouteMeta = Omit<DeclarationsV1["http"]["routes"][number], "timeoutMs" | "public"> & {
  /** Defaults to 15000; at most 18000. */
  timeoutMs?: number;
};

export interface DefineServiceOptions<S extends TObject> {
  /** The service name, written to every log line and the declarations. */
  name: string;
  /** The service version, written to log lines when given. */
  version?: string;
  config: Omit<LoadConfigOptions<S>, "env"> & { env?: LoadConfigOptions<S>["env"] };
  /** Services this one calls. Each needs a setting `uses.<name>.url` in the configuration. */
  uses?: readonly string[];
  http: { port?: number; routes: readonly RouteMeta[] };
  /** The service has its own database; `poolMax` is its connection pool size (D-07). Omit for a service without one. */
  database?: { poolMax: number };
}

export interface StartedService<S extends TObject> {
  config: LoadedConfig<S>;
  logger: ChassisLogger;
  lifecycle: Lifecycle;
}

export interface Service<S extends TObject> {
  readonly name: string;
  /** The declarations document this definition exports. Not yet validated. */
  declarations(): DeclarationsV1;
  /**
   * Loads the configuration and checks the declared dependencies. Throws one
   * {@link ConfigError} listing every problem.
   */
  loadConfig(): LoadedConfig<S>;
  /** One line per setting with its source; secrets are hidden. */
  describe(): string[];
  /**
   * Starts the service: configuration (or print every error and exit 1), logger,
   * exception reporter, SIGTERM drain, all inside the `chassis.startup` span.
   * The caller then starts its server and calls `lifecycle.markReady()`.
   */
  start(): Promise<StartedService<S>>;
}

/** What the command line needs from a definition. */
export type ServiceDefinition = Pick<Service<TObject>, "name" | "declarations" | "describe">;

/** Set by `chassis declarations export` to take the definition without starting it. */
export const CAPTURE = Symbol.for("chassis.declarations.capture");

/** Thrown by `start()` while a definition is being captured for export. */
export class CaptureStop extends Error {
  constructor() {
    super("start() skipped: the definition is being captured");
    this.name = "CaptureStop";
  }
}

/** The whole bootstrap of a service is one call to this (REQ-3.1). */
export function defineService<S extends TObject>(options: DefineServiceOptions<S>): Service<S> {
  const uses = options.uses ?? [];
  const env = (): Readonly<Record<string, string | undefined>> => options.config.env ?? process.env;

  const load = (): LoadedConfig<S> => {
    const errors: string[] = [];
    let config: LoadedConfig<S> | undefined;
    try {
      config = loadConfig({ ...options.config, env: env() });
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      errors.push(...e.errors);
    }
    if (config !== undefined) {
      const settings = config.settings as Record<string, unknown>;
      const deps = (settings["uses"] ?? {}) as Record<string, { url?: unknown } | undefined>;
      for (const dep of uses) {
        const url = deps[dep]?.url;
        if (typeof url !== "string" || url === "") {
          errors.push(`dependency ${dep}: setting uses.${dep}.url is required`);
        }
      }
    }
    if (errors.length > 0) throw new ConfigError(errors);
    return config as LoadedConfig<S>;
  };

  const service: Service<S> = {
    name: options.name,
    declarations() {
      return {
        schemaVersion: 1,
        service: { name: options.name, chassisVersion },
        http: {
          port: options.http.port ?? 8080,
          routes: options.http.routes.map((r) => ({
            method: r.method,
            path: r.path,
            timeoutMs: r.timeoutMs ?? 15000,
            auth: r.auth,
            callers: r.callers,
            public: false as const,
            idempotent: r.idempotent,
          })),
        },
        uses: [...uses],
        secrets: [...(options.config.secrets ?? [])],
        calls: [],
        ...(options.database === undefined ? {} : { database: { poolMax: options.database.poolMax } }),
      };
    },
    loadConfig: load,
    describe: () => describeConfig(load()),
    async start() {
      if ((globalThis as Record<symbol, unknown>)[CAPTURE] !== undefined) throw new CaptureStop();
      return runStartupSpan(() => {
        let config: LoadedConfig<S>;
        try {
          config = load();
        } catch (e) {
          if (!(e instanceof ConfigError)) throw e;
          const boot = createChassisLogger({ service: options.name, ...(options.version === undefined ? {} : { version: options.version }) });
          for (const line of e.errors) boot.error({ event: "chassis.config.invalid" }, line);
          return process.exit(1);
        }
        const secrets = Object.fromEntries(config.secretNames.map((n) => [n, config.secret(n)]));
        const logger = createChassisLogger({
          service: options.name,
          ...(options.version === undefined ? {} : { version: options.version }),
          secrets,
        });
        installReporter(logger);
        installDrain(logger);
        return { config, logger, lifecycle };
      });
    },
  };

  const capture = (globalThis as Record<symbol, unknown>)[CAPTURE];
  if (typeof capture === "function") (capture as (s: Service<S>) => void)(service);
  return service;
}
