import { NodeSDK } from "@opentelemetry/sdk-node";
import { startEventLoopDelay } from "./event-loop.js";
import { setTelemetryShutdown } from "./shutdown.js";

// Loaded with `node --import @outer-pale/chassis-core/register`. The SDK reads
// OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_PROTOCOL and OTEL_SERVICE_NAME
// from the environment and sends traces and metrics over OTLP. With OTEL_METRICS_EXPORTER
// unset, metrics go over OTLP every OTEL_METRIC_EXPORT_INTERVAL (default 60 s) and once more
// at shutdown; chassis-http's metrics.test.ts pins that default (06-01).
const sdk = new NodeSDK();
sdk.start();
startEventLoopDelay();

let stopping: Promise<void> | undefined;
const shutdown = (): Promise<void> => (stopping ??= sdk.shutdown().catch(() => undefined));

setTelemetryShutdown(shutdown);
process.once("beforeExit", () => void shutdown());
