// Run with `node --import @outer-pale/chassis-core/register test/fixtures/metrics-svc.ts`: one request, then exit.
import Type from "typebox";
import { createChassisLogger, createLifecycle, flushTelemetry } from "@outer-pale/chassis-core";
import { http } from "@outer-pale/chassis-http";
import { authed, auth } from "../helpers.ts";

const app = await http({
  routes: [
    {
      method: "GET",
      path: "/v1/widgets/{id}",
      auth: "internal",
      callers: "person",
      idempotent: "optional",
      schema: { params: Type.Object({ id: Type.String() }), response: { 200: Type.Object({ ok: Type.Boolean() }) } },
      handler: () => ({ ok: true }),
    },
  ],
  logger: createChassisLogger({ service: "metrics-svc", write: () => undefined }),
  auth,
  lifecycle: createLifecycle(),
});
const r = await app.inject({ method: "GET", url: "/v1/widgets/42", headers: authed });
if (r.statusCode !== 200) throw new Error(`fixture request answered ${r.statusCode}`);
await app.close();
await flushTelemetry();
