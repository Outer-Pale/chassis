import Type from "typebox";
import { describe, expect, it } from "vitest";
import { createChassisLogger, createLifecycle } from "@outer-pale/chassis-core";
import { http, type RouteDeclaration } from "@outer-pale/chassis-http";
import { auth, authed } from "./helpers.js";

// L26 (review 06-10, S5 "Postgres down"): a request that fails because the database cannot be reached answers
// 503 retryable at once, not a 500 until /readyz fails.

const echo = Type.Object({ ok: Type.Boolean() });
const failing = (error: unknown): RouteDeclaration => ({
  method: "GET",
  path: "/v1/things",
  auth: "internal",
  callers: "person",
  idempotent: "optional",
  schema: { response: { 200: echo } },
  handler: () => {
    throw error;
  },
});

async function call(error: unknown) {
  const lines: Record<string, unknown>[] = [];
  const logger = createChassisLogger({ service: "t", write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
  const app = await http({ routes: [failing(error)], logger, auth, lifecycle: createLifecycle() });
  try {
    const res = await app.inject({ method: "GET", url: "/v1/things", headers: authed });
    return { status: res.statusCode, body: res.json() as Record<string, unknown>, lines };
  } finally {
    await app.close();
  }
}

const withCode = (code: string) => Object.assign(new Error("x"), { code });

describe("database unavailable (L26)", () => {
  it.each([
    ["a refused connection", withCode("ECONNREFUSED")],
    ["a reset connection", withCode("ECONNRESET")],
    ["Postgres shutting down (57P01)", withCode("57P01")],
    ["Postgres starting up (57P03)", withCode("57P03")],
    ["a connection exception (08006)", withCode("08006")],
    ["too many connections (53300)", withCode("53300")],
    ["a dropped connection", new Error("Connection terminated unexpectedly")],
    ["a client whose connection failed", new Error("Client has encountered a connection error and is not queryable")],
    ["no pooled connection in time", new Error("timeout exceeded when trying to connect")],
    ["every address refused", new AggregateError([withCode("ECONNREFUSED"), withCode("ECONNREFUSED")])],
  ])("%s answers 503 retryable with one warning and no exception report", async (_name, error) => {
    const { status, body, lines } = await call(error);
    expect(status).toBe(503);
    expect(body).toMatchObject({ code: "unavailable", status: 503, retryable: true });
    expect(lines.filter((l) => l["event"] === "chassis.http.database_unavailable")).toHaveLength(1);
    expect(lines.filter((l) => l["event"] === "chassis.http.unhandled_error")).toHaveLength(0);
  });

  it.each([
    ["a plain error", new Error("boom")],
    ["another SQLSTATE (23505)", withCode("23505")],
    ["a statement timeout (57014)", withCode("57014")],
    ["a protocol violation (08P01), such as too many parameters", withCode("08P01")],
  ])("%s is still a 500 with one exception report", async (_name, error) => {
    const { status, body, lines } = await call(error);
    expect(status).toBe(500);
    expect(body).toMatchObject({ code: "internal-error", retryable: false });
    expect(lines.filter((l) => l["event"] === "chassis.http.unhandled_error")).toHaveLength(1);
  });
});
