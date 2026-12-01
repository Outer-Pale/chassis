# @outer-pale/chassis-http

## 0.1.3

### Patch Changes

- Add the `none-internal` route kind, allowed only in a service named `edge-auth`, and `mintAccessToken` with RSA test keys for Keycloak-like tokens. `conformance()` skips token checks on `none-internal` routes with a stated reason.
- @outer-pale/chassis-core@0.1.3

## 0.1.2

### Patch Changes

- OpenAPI 3.1 export (`chassis openapi export`, `exportOpenApi`) with the platform Spectral ruleset shipped as `@outer-pale/chassis-http/contract/spectral.yaml`, the `contract` gates of `release.yml` (export and diff, oasdiff breaking, Spectral), and `conformance(service, { routes })` in chassis-testing with six named identity, Problem and deadline checks.
- 9ffb913: Request deadline: `x-chassis-budget-ms` (0 included) and the route's `timeoutMs` become an abort signal (`requestSignal`), and a spent budget answers 504 `deadline-exceeded` without calling the handler. Signed `pageToken` helpers (`encodePageToken`, `decodePageToken`); a tampered token answers 400.
- a8a6f79: Internal-token verification in `http()` (a required `auth` option, `AuthSettings`, `InternalTokenClaims`, a frozen `request.caller`) and the test token minter and JWKS server in `chassis-testing`.
- 7a9d205: RFC 9457 Problem responses for every error, with the type base `https://outer-pale.github.io/set-piece-project/problems/`, and one exception report per unknown handler failure.
- Updated dependencies
  - @outer-pale/chassis-core@0.1.2

## 0.1.1

### Patch Changes

- Chassis-core gains the service lifecycle, SIGTERM drain, `defineService`, the `chassis` command and `createLifecycle`. Chassis-http gains `http()`, the Fastify 5 preset with schema-checked routes, `/livez` and `/readyz` and a drain that waits for requests in progress.
- Updated dependencies
  - @outer-pale/chassis-core@0.1.1

## 0.1.0

### Minor Changes

- First release: the eight chassis packages at 0.1.0.
