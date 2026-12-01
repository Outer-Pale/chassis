import { describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { http } from "@outer-pale/chassis-http";
import { auth } from "./helpers.js";

async function build() {
  const lifecycle = createLifecycle();
  const logger = createChassisLogger({ service: "t", write: () => undefined });
  const app = await http({ routes: [], logger, auth, lifecycle });
  lifecycle.markReady();
  return { app, lifecycle };
}
const readyz = async (app: Awaited<ReturnType<typeof build>>["app"]) => {
  const r = await app.inject({ method: "GET", url: "/readyz" });
  return { status: r.statusCode, body: r.json() as { status: string; failing?: string[]; informational?: string[] } };
};

describe("readyz informational checks (R-6, D-28)", () => {
  it("readyz informational: a failing informational check gives 200 and is named in the body", async () => {
    const { app, lifecycle } = await build();
    lifecycle.addReadinessCheck("kafka", async () => "broker unreachable", { informational: true });
    expect(await readyz(app)).toEqual({ status: 200, body: { status: "ready", informational: ["kafka"] } });
  });

  it("a rejecting informational check also gives 200", async () => {
    const { app, lifecycle } = await build();
    lifecycle.addReadinessCheck("kafka", () => Promise.reject(new Error("boom")), { informational: true });
    expect((await readyz(app)).status).toBe(200);
  });

  it("a healthy informational check is not listed", async () => {
    const { app, lifecycle } = await build();
    lifecycle.addReadinessCheck("kafka", async () => true, { informational: true });
    expect(await readyz(app)).toEqual({ status: 200, body: { status: "ready" } });
  });

  it("a failing normal check still gives 503, next to an informational one", async () => {
    const { app, lifecycle } = await build();
    lifecycle.addReadinessCheck("kafka", async () => "down", { informational: true });
    lifecycle.addReadinessCheck("database", async () => "down");
    expect(await readyz(app)).toEqual({ status: 503, body: { status: "not ready", failing: ["database"] } });
  });
});
