import { afterAll, beforeAll, expect, test } from "vitest";
import { startTestOpenFga, type TestOpenFga } from "../src/openfga.js";

let fga: TestOpenFga;

beforeAll(async () => {
  fga = await startTestOpenFga();
}, 180_000);

afterAll(async () => {
  await fga?.stop();
});

test("openfga: real server answers a check", async () => {
  const storeId = await fga.createStore("chassis-testing");
  const modelId = await fga.writeModel(storeId, {
    schema_version: "1.1",
    type_definitions: [
      { type: "user" },
      { type: "doc", relations: { viewer: { this: {} } }, metadata: { relations: { viewer: { directly_related_user_types: [{ type: "user" }] } } } },
    ],
  });
  const call = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
    const r = await fetch(`${fga.url}/stores/${storeId}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${fga.presharedKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(r.status).toBe(200);
    return (await r.json()) as Record<string, unknown>;
  };
  await call("/write", { authorization_model_id: modelId, writes: { tuple_keys: [{ user: "user:ann", relation: "viewer", object: "doc:1" }] } });
  const check = (user: string) => call("/check", { authorization_model_id: modelId, tuple_key: { user, relation: "viewer", object: "doc:1" } });
  expect((await check("user:ann")).allowed).toBe(true);
  expect((await check("user:bob")).allowed).toBe(false);

  const noKey = await fetch(`${fga.url}/stores/${storeId}/check`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ authorization_model_id: modelId, tuple_key: { user: "user:ann", relation: "viewer", object: "doc:1" } }) });
  expect(noKey.status).toBe(401);
});
