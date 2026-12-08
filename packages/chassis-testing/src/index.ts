export { conformance, NONE_INTERNAL_SKIP_REASON } from "./conformance.js";
export type { ConformanceAggregate, ConformanceDatabase, ConformanceOptions, ConformanceRoute, ConformanceService, InjectableService } from "./conformance.js";
export {
  CHASSIS_GLOBAL_TABLES,
  GLOBAL_MARKER,
  TENANT_A,
  TENANT_B,
  checkAnotherTenantRowIs404,
  checkAppRoleNotOwner,
  checkForgetfulQuery,
  checkIfMatch,
  checkReadSendsEtag,
  checkRouteIdempotency,
  checkTenantFirstAndRls,
  markedGlobalTables,
  seedTenantRows,
} from "./conformance-tenancy.js";
export type { ConformanceConnection, DeclaredRoute, RouteCheckContext, SeededRows, TenantFirstOptions } from "./conformance-tenancy.js";
export { startTestJwks } from "./jwks.js";
export type { TestJwks, TestJwksAlg } from "./jwks.js";
export { TEST_ISSUER, mintAccessToken, mintInternalToken } from "./minter.js";
export type { AccessTokenOptions, MintAlg, MintClaims, MintOptions } from "./minter.js";
export { TEST_DB_PASSWORD, startTestPostgres } from "./postgres.js";
export type { StartTestPostgresOptions, TestPostgres, TestPostgresService } from "./postgres.js";
export { ADDITIVE_RULES, ENFORCED_RULES, migrationGates } from "./migration-gates.js";
export type { MigrationFinding, MigrationGate, MigrationGatesOptions, MigrationGatesResult } from "./migration-gates.js";
export { compareRevisions } from "./schema-compat.js";
export { schemaGates } from "./schema-gates.js";
export type { SchemaFinding, SchemaGate, SchemaGatesOptions, SchemaGatesResult } from "./schema-gates.js";
export { assertOutbox, readOutbox } from "./outbox-assert.js";
export type { ExpectedOutbox, OutboxAdmin, OutboxQueryClient, OutboxRecord } from "./outbox-assert.js";
export { startTestKafka } from "./kafka.js";
export type { TestKafka } from "./kafka.js";
export {
  EVENT_CALLER,
  EXPECTED_EVENT_TABLES,
  checkChangeWithoutEventFails,
  checkEnvelopeFromCaller,
  checkEventTables,
  checkOutboxPrivileges,
  checkUndeclaredTypeRefused,
  readOutboxAs,
} from "./conformance-events.js";
export type { ConformanceEvents, EventCaller, EventCheckContext, EventProbeContext, EventProbes } from "./conformance-events.js";
export { startTestOpenFga } from "./openfga.js";
export type { TestOpenFga } from "./openfga.js";
export { startFakeOpenFga } from "./fake-openfga.js";
export type { FakeOpenFga, FakeOpenFgaFailure, FakeOpenFgaOptions, FakeOpenFgaRequest } from "./fake-openfga.js";
export {
  AUTHZ_CHECK_NAMES,
  authzChecks,
  checkCrossTenantNoCall,
  checkOwnCredentialCannotWrite,
  checkPersonRouteRefusesService,
  checkRefusalAuditOnce,
  checkRelationsDeclared,
  checkServiceRouteRefusesPerson,
  KNOWN_FAILING_R8,
} from "./conformance-authz.js";
export type { AuthzCheck, AuthzCheckContext, AuthzRelationDeclaration, AuthzRoute, ConformanceAuthz } from "./conformance-authz.js";
