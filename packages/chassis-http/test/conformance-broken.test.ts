import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createVitest } from "vitest/node";
import { AUTHZ_CHECK_NAMES } from "@outer-pale/chassis-testing";
import { IDENTITY_FAULTS } from "./fixtures/broken-identity.js";

const root = fileURLToPath(new URL("..", import.meta.url));

// ADR 0026 (conformance row): the suite is itself tested. conformance() runs once per broken fixture, in a nested
// Vitest, and in each suite exactly the targeted check fails and every other check passes (E09 spec REQ-01).
it("each broken fixture fails exactly the check it targets", async () => {
  const vitest = await createVitest("test", {
    root,
    include: ["test/fixtures/conformance-broken.fixture.ts"],
    watch: false,
    reporters: [],
  });
  try {
    await vitest.start();
    const results = vitest.state.getTestModules().flatMap((m) => [...m.children.allTests()].map((t) => ({ name: t.fullName, state: t.result().state })));
    for (const [check, fault] of Object.entries(IDENTITY_FAULTS)) {
      const suite = results.filter((r) => r.name.startsWith(`conformance: broken-${fault} > `));
      expect(suite.length, `the suite for ${fault} ran`).toBeGreaterThan(0);
      expect(suite.filter((r) => r.state === "failed").map((r) => r.name), fault).toEqual([`conformance: broken-${fault} > ${check}`]);
      expect(suite.filter((r) => r.state !== "failed" && r.state !== "passed"), `${fault}: nothing skipped`).toEqual([]);
    }
  } finally {
    await vitest.close();
  }
}, 120_000);

/**
 * Where each check's broken fixture is proven. The database checks were proven when they were written, one test per
 * check with a passing and a broken variant; the six inline checks are proven above.
 */
const PROVEN_BY: Record<string, { file: string; test: string }> = {
  ...Object.fromEntries(Object.keys(IDENTITY_FAULTS).map((check) => [check, { file: "chassis-http/test/conformance-broken.test.ts", test: "each broken fixture fails exactly the check it targets" }])),
  "tenancy: tenant first and RLS on": { file: "chassis-http/test/conformance-tenancy.test.ts", test: "fails a table without RLS" },
  "tenancy: app role not owner": { file: "chassis-http/test/conformance-tenancy.test.ts", test: "fails a service that connects as the owner" },
  "tenancy: forgetful query sees one tenant": { file: "chassis-http/test/conformance-tenancy.test.ts", test: "a query with no where clause sees one tenant under RLS, and both without it" },
  "tenancy: another tenant's row is 404": { file: "chassis-http/test/conformance-tenancy.test.ts", test: "a path without RLS answers 200 and fails" },
  "etag: read sends ETag": { file: "chassis-http/test/conformance-tenancy.test.ts", test: "one that omits it fails" },
  "etag: If-Match 428 and 412": { file: "chassis-http/test/conformance-tenancy.test.ts", test: "one that ignores it fails" },
  "events: chassis tables match the design": { file: "chassis-testing/test/conformance-events.test.ts", test: "events tables: missing index fails" },
  "events: app role cannot rewrite the outbox": { file: "chassis-testing/test/conformance-events.test.ts", test: "app role: update granted back fails" },
  "events: undeclared type refused at write": { file: "chassis-testing/test/conformance-events.test.ts", test: "undeclared type: a probe that resolves and writes fails" },
  "events: envelope from the caller": { file: "chassis-testing/test/conformance-events.test.ts", test: "envelope: a row naming someone else fails" },
  "events: change without event fails commit": { file: "chassis-testing/test/conformance-events.test.ts", test: "change without event: a probe that commits fails" },
  "routes: create and change declare idempotency": { file: "chassis-http/test/conformance-tenancy.test.ts", test: "fails a POST with no idempotent" },
  ...Object.fromEntries(Object.values(AUTHZ_CHECK_NAMES).map((check) => [check, { file: "chassis-testing/test/conformance-authz.test.ts", test: "every check fails, by name, on the broken one" }])),
};

it("every check conformance() registers names a test that proves it against a broken fixture", () => {
  const packages = fileURLToPath(new URL("../../", import.meta.url));
  const source = readFileSync(`${packages}chassis-testing/src/conformance.ts`, "utf8");
  const registered = [...source.matchAll(/(?:vitestIt|\bit)\("([^"]+)"/g)].map((m) => m[1] ?? "");
  const checks = [...registered, ...Object.values(AUTHZ_CHECK_NAMES)];
  expect(Object.keys(PROVEN_BY).sort()).toEqual([...checks].sort());
  for (const [check, { file, test }] of Object.entries(PROVEN_BY)) {
    expect(readFileSync(`${packages}${file}`, "utf8"), `${check}: ${file}`).toContain(test);
  }
});
