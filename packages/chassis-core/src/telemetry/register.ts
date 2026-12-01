import { NodeSDK } from "@opentelemetry/sdk-node";
import { setTelemetryShutdown } from "./shutdown.js";

// Loaded with `node --import @outer-pale/chassis-core/register`. The SDK reads
// OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_PROTOCOL and OTEL_SERVICE_NAME
// from the environment and sends traces and metrics over OTLP.
const sdk = new NodeSDK();
sdk.start();

let stopping: Promise<void> | undefined;
const shutdown = (): Promise<void> => (stopping ??= sdk.shutdown().catch(() => undefined));

setTelemetryShutdown(shutdown);
process.once("beforeExit", () => void shutdown());
