import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { chassisConfig } from "../index.js";

const cwd = fileURLToPath(new URL("./fixtures/", import.meta.url));

async function lint(file, service = "sample") {
  const eslint = new ESLint({ cwd, overrideConfigFile: true, overrideConfig: chassisConfig({ service }) });
  const [result] = await eslint.lintFiles([file]);
  return result.messages;
}

test("indirect: import() of every restricted module is refused", async () => {
  const messages = await lint("dynamic-imports.ts");
  assert.deepEqual(messages.map((m) => m.line), [2, 3, 4, 5]);
  assert.match(messages[0].message, /DB-3/);
  assert.match(messages[1].message, /chassis-events/);
  assert.match(messages[2].message, /chassis-authz/);
  assert.match(messages[3].message, /permissions service writes/);
});

test("indirect: permissions may import() the write entry, and nothing else", async () => {
  const messages = await lint("dynamic-imports.ts", "permissions");
  assert.deepEqual(messages.map((m) => m.line), [2, 3, 4]);
});

test("indirect: require() of a restricted module is refused", async () => {
  const messages = (await lint("requires.js")).filter((m) => m.ruleId === "no-restricted-syntax");
  assert.deepEqual(messages.map((m) => m.line), [1, 2]);
  assert.match(messages[0].message, /DB-3/);
  assert.match(messages[1].message, /permissions service writes/);
});

test("indirect: db.pool and a hand-set tenant are raw database paths", async () => {
  const messages = await lint("raw-db-paths.ts");
  assert.deepEqual(messages.map((m) => m.line), [4, 5]);
  for (const m of messages) assert.match(m.message, /DB-3/);
});

test("indirect: destructured roles and an admin-like includes are role checks", async () => {
  const messages = await lint("role-check-indirect.ts");
  assert.deepEqual(messages.map((m) => m.line), [2, 3]);
  for (const m of messages) assert.match(m.message, /can\(\)/);
});

test("indirect: destructured pool, subpaths, template sources and upper-case set_config are refused", async () => {
  const messages = (await lint("indirect-more.ts")).filter((m) => m.ruleId === "no-restricted-syntax");
  assert.deepEqual(messages.map((m) => m.line), [3, 4, 5, 6]);
  assert.match(messages[2].message, /chassis-events/);
});

test("indirect: includes() of a path or a word that only contains admin is not a role check", async () => {
  assert.deepEqual(await lint("not-role-checks.ts"), []);
});
