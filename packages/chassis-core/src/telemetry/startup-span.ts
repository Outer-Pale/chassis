import { SpanStatusCode, context, trace } from "@opentelemetry/api";

export const STARTUP_SPAN_NAME = "chassis.startup";

/**
 * Runs service start-up inside the `chassis.startup` span and ends the span when
 * `fn` settles. Log lines and reports written inside carry its trace id.
 */
export async function runStartupSpan<T>(fn: () => Promise<T> | T): Promise<T> {
  const span = trace.getTracer("@outer-pale/chassis-core").startSpan(STARTUP_SPAN_NAME);
  try {
    return await context.with(trace.setSpan(context.active(), span), fn);
  } catch (error) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    span.end();
  }
}
