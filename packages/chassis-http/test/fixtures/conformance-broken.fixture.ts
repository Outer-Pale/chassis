// Not a test file of its own (the name does not match Vitest's include): conformance-broken.test.ts runs it in a
// nested Vitest and expects exactly one check to fail in each suite.
import { conformance } from "@outer-pale/chassis-testing";
import { IDENTITY_FAULTS, brokenService } from "./broken-identity.js";

for (const fault of Object.values(IDENTITY_FAULTS)) {
  conformance(brokenService(fault), { routes: [{ method: "GET", url: "/v1/examples/1" }] });
}
