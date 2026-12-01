import { buildAuthzFixture, fixtureDeclaration, type AuthzFixtureFaults, type AuthzFixtureOptions } from "./authz-pass.js";
import type { InjectableService } from "../../src/conformance.js";

/** Every rule the authz checks hold a service to, broken at once: each check must fail on this fixture (D-32). */
export const ALL_FAULTS: Required<AuthzFixtureFaults> = {
  relationWithoutSensitivity: true,
  auditEveryRefusal: true,
  checkBeforeTenant: true,
  servePersonOnServiceRoute: true,
  serveServiceOnPersonRoute: true,
};

export const brokenDeclaration = () => fixtureDeclaration(ALL_FAULTS);

export function buildBrokenAuthzFixture(options: Omit<AuthzFixtureOptions, "faults">): InjectableService {
  return buildAuthzFixture({ ...options, faults: ALL_FAULTS });
}
