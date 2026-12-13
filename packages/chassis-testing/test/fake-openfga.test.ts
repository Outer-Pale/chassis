import { afterEach, beforeEach, expect, test } from "vitest";
import { startFakeOpenFga, type FakeOpenFga } from "../src/fake-openfga.js";

const KEY = "test-key";
const STORE = "01STORE";
let fake: FakeOpenFga;

beforeEach(async () => {
  fake = await startFakeOpenFga({ storeId: STORE, modelId: "01MODEL", presharedKey: KEY, tuples: [["user:ann", "viewer", "doc:1"]] });
});
afterEach(async () => {
  await fake.stop();
});

const post = (path: string, body: unknown, key: string | null = KEY, signal?: AbortSignal) =>
  fetch(`${fake.url}/stores/${STORE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key === null ? {} : { authorization: `Bearer ${key}` }) },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  });
const tuple = (user: string, relation = "viewer", object = "doc:1") => ({ user, relation, object });

test("fake-check: an allowed tuple answers allowed true, anything else false", async () => {
  expect(await (await post("/check", { tuple_key: tuple("user:ann") })).json()).toEqual({ allowed: true });
  expect(await (await post("/check", { tuple_key: tuple("user:bob") })).json()).toEqual({ allowed: false });
  fake.allow("user:bob", "viewer", "doc:1");
  expect(await (await post("/check", { tuple_key: tuple("user:bob") })).json()).toEqual({ allowed: true });
  fake.revoke("user:bob", "viewer", "doc:1");
  expect(await (await post("/check", { tuple_key: tuple("user:bob") })).json()).toEqual({ allowed: false });
});

test("fake-batch-check: answers result keyed by each correlation_id", async () => {
  const r = await post("/batch-check", {
    checks: [
      { tuple_key: tuple("user:ann"), correlation_id: "a-1" },
      { tuple_key: tuple("user:bob"), correlation_id: "b-2" },
    ],
  });
  expect(await r.json()).toEqual({ result: { "a-1": { allowed: true }, "b-2": { allowed: false } } });
});

test("fake-list-objects: answers the objects of a type the user has the relation on", async () => {
  fake.allow("user:ann", "viewer", "doc:2");
  fake.allow("user:ann", "viewer", "folder:9");
  fake.allow("user:bob", "viewer", "doc:3");
  const r = await post("/list-objects", { type: "doc", relation: "viewer", user: "user:ann" });
  expect(((await r.json()) as { objects: string[] }).objects.sort()).toEqual(["doc:1", "doc:2"]);
});

test("fake-read: a full tuple key answers that tuple when stored, and no tuples otherwise", async () => {
  expect(await (await post("/read", { tuple_key: tuple("user:ann") })).json()).toEqual({
    tuples: [{ key: tuple("user:ann") }],
    continuation_token: "",
  });
  expect(await (await post("/read", { tuple_key: tuple("user:bob") })).json()).toEqual({ tuples: [], continuation_token: "" });
});

test("fake-get-store: GET on the store answers 200, as OpenFGA does for a store that exists", async () => {
  const r = await fetch(`${fake.url}/stores/${STORE}`, { headers: { authorization: `Bearer ${KEY}` } });
  expect(r.status).toBe(200);
});

test("fake-write: duplicate writes and missing deletes change the set and never error", async () => {
  const write = { writes: { tuple_keys: [tuple("user:cy")], on_duplicate: "ignore" } };
  expect((await post("/write", write)).status).toBe(200);
  expect((await post("/write", write)).status).toBe(200);
  expect(await (await post("/check", { tuple_key: tuple("user:cy") })).json()).toEqual({ allowed: true });
  const del = { deletes: { tuple_keys: [tuple("user:cy")], on_missing: "ignore" } };
  expect((await post("/write", del)).status).toBe(200);
  expect((await post("/write", del)).status).toBe(200);
  expect(await (await post("/check", { tuple_key: tuple("user:cy") })).json()).toEqual({ allowed: false });
});

test("fake-records: requests() lists method, path, headers and body of every call in order", async () => {
  await post("/check", { tuple_key: tuple("user:ann") });
  await post("/write", { writes: { tuple_keys: [] } });
  const seen = fake.requests();
  expect(seen.map((r) => [r.method, r.path])).toEqual([
    ["POST", `/stores/${STORE}/check`],
    ["POST", `/stores/${STORE}/write`],
  ]);
  expect(seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  expect(seen[0]?.body).toEqual({ tuple_key: tuple("user:ann") });
});

test("fake-failures: failNext makes the next n calls answer 503, hang or malformed", async () => {
  fake.failNext(2, "503");
  expect((await post("/check", { tuple_key: tuple("user:ann") })).status).toBe(503);
  expect((await post("/check", { tuple_key: tuple("user:ann") })).status).toBe(503);
  expect((await post("/check", { tuple_key: tuple("user:ann") })).status).toBe(200);

  fake.failNext(1, "malformed");
  const bad = await post("/check", { tuple_key: tuple("user:ann") });
  expect(bad.status).toBe(200);
  await expect(bad.json()).rejects.toThrow();

  fake.failNext(1, "hang");
  await expect(post("/check", { tuple_key: tuple("user:ann") }, KEY, AbortSignal.timeout(300))).rejects.toThrow();
  expect((await post("/check", { tuple_key: tuple("user:ann") })).status).toBe(200);
});

test("fake-auth: a call without the configured Bearer key answers 401", async () => {
  expect((await post("/check", { tuple_key: tuple("user:ann") }, null)).status).toBe(401);
  expect((await post("/check", { tuple_key: tuple("user:ann") }, "wrong")).status).toBe(401);
});
