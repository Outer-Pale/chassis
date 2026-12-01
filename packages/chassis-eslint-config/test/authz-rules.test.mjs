import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { chassisConfig } from "../index.js";

const cwd = fileURLToPath(new URL("./fixtures/", import.meta.url));

async function lint(file, service) {
  const eslint = new ESLint({
    cwd,
    overrideConfigFile: true,
    overrideConfig: chassisConfig({ service }),
  });
  const [result] = await eslint.lintFiles([file]);
  return result.messages;
}

test("authz-rules: @openfga/sdk import is refused", async () => {
  const messages = await lint("imports-openfga-sdk.ts", "sample");
  assert.deepEqual(
    messages.map((m) => m.ruleId),
    ["no-restricted-imports"],
  );
  assert.match(messages[0].message, /chassis-authz/);
});

test("authz-rules: write-entry-refused-in-sample", async () => {
  const messages = await lint("writes-relationships.ts", "sample");
  assert.deepEqual(
    messages.map((m) => m.ruleId),
    ["no-restricted-imports"],
  );
  assert.match(messages[0].message, /permissions/);
});

test("authz-rules: write-entry-allowed-in-permissions", async () => {
  assert.deepEqual(await lint("writes-relationships.ts", "permissions"), []);
});

test("authz-rules: write-entry-refused-when-the-service-is-unknown", async () => {
  const messages = await lint("writes-relationships.ts", undefined);
  assert.equal(messages.length, 1);
});

for (const service of ["sample", "permissions"]) {
  test(`authz-rules: role-check-refused in ${service}`, async () => {
    const messages = await lint("role-check.ts", service);
    assert.deepEqual(
      messages.map((m) => m.ruleId),
      ["no-restricted-syntax", "no-restricted-syntax", "no-restricted-syntax"],
    );
    for (const m of messages) assert.match(m.message, /can\(\)/);
  });
}

test("authz-rules: checks-only-clean", async () => {
  assert.deepEqual(await lint("checks-only.ts", "sample"), []);
});

test("authz-rules: sdk-still-refused-in-permissions", async () => {
  const messages = await lint("imports-openfga-sdk.ts", "permissions");
  assert.equal(messages.length, 1);
  assert.match(messages[0].message, /chassis-authz/);
});
