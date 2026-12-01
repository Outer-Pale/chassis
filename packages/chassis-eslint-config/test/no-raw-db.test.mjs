import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import config from "../index.js";

const cwd = fileURLToPath(new URL("./fixtures/", import.meta.url));
const eslint = new ESLint({ cwd, overrideConfigFile: true, overrideConfig: config });

async function lint(file) {
  const [result] = await eslint.lintFiles([file]);
  return result.messages;
}

test("imports-pg: one no-restricted-imports error", async () => {
  const messages = await lint("imports-pg.ts");
  assert.deepEqual(
    messages.map((m) => m.ruleId),
    ["no-restricted-imports"],
  );
});

test("new-pool: one no-restricted-syntax error naming Pool", async () => {
  const messages = await lint("new-pool.ts");
  assert.deepEqual(
    messages.map((m) => m.ruleId),
    ["no-restricted-syntax"],
  );
  assert.match(messages[0].message, /Pool/);
});

test("sql-raw: one no-restricted-syntax error naming sql.raw", async () => {
  const messages = await lint("sql-raw.ts");
  assert.deepEqual(
    messages.map((m) => m.ruleId),
    ["no-restricted-syntax"],
  );
  assert.match(messages[0].message, /sql\.raw/);
});

test("clean: no errors from the raw-database rules", async () => {
  const messages = await lint("clean.ts");
  const raw = messages.filter(
    (m) => m.ruleId === "no-restricted-imports" || m.ruleId === "no-restricted-syntax",
  );
  assert.deepEqual(raw, []);
});
