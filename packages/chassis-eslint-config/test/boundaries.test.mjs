import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { chassisConfig } from "../index.js";

const cwd = fileURLToPath(new URL("./fixtures/svc/", import.meta.url));

async function lint(file) {
  const eslint = new ESLint({ cwd, overrideConfigFile: true, overrideConfig: chassisConfig({ service: "svc" }) });
  const [result] = await eslint.lintFiles([file]);
  return result.messages;
}

test("boundaries: a relative import that stays in the package is clean", async () => {
  assert.deepEqual(await lint("spec/inside.ts"), []);
});

test("boundaries: import, export-from and import() that leave the package are refused (ADR 0002)", async () => {
  const messages = await lint("src/outside.ts");
  assert.deepEqual(
    messages.map((m) => [m.line, m.ruleId]),
    [
      [1, "chassis/no-import-outside-package"],
      [2, "chassis/no-import-outside-package"],
      [3, "chassis/no-import-outside-package"],
    ],
  );
  for (const m of messages) assert.match(m.message, /ADR 0002/);
});

test("boundaries: require() that leaves the package is refused", async () => {
  const messages = (await lint("src/outside-require.js")).filter((m) => m.ruleId === "chassis/no-import-outside-package");
  assert.deepEqual(messages.map((m) => m.line), [1]);
});

test("boundaries: a folder whose name starts with two dots is still inside the package", async () => {
  assert.deepEqual(await lint("root.ts"), []);
});
