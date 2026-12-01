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

async function lintSource(code) {
  const [result] = await eslint.lintText(code, { filePath: "inline.ts" });
  return result.messages;
}

test("no-kafka-import: imports-kafka fixture gives one error naming chassis-events", async () => {
  const messages = await lint("imports-kafka.ts");
  assert.deepEqual(
    messages.map((m) => m.ruleId),
    ["no-restricted-imports"],
  );
  assert.match(messages[0].message, /chassis-events/);
});

for (const name of ["kafkajs", "node-rdkafka"]) {
  test(`no-kafka-import: ${name} gives one error`, async () => {
    const messages = await lintSource(`import * as k from "${name}";\nexport const c = k;\n`);
    assert.deepEqual(
      messages.map((m) => m.ruleId),
      ["no-restricted-imports"],
    );
    assert.match(messages[0].message, /chassis-events/);
  });
}

test("no-kafka-import: clean passes and the raw-db rule still fires on imports-pg", async () => {
  const clean = await lint("clean.ts");
  assert.deepEqual(clean.filter((m) => m.ruleId === "no-restricted-imports"), []);
  const pg = await lint("imports-pg.ts");
  assert.equal(pg.length, 1);
  assert.match(pg[0].message, /db\.tx/);
});
