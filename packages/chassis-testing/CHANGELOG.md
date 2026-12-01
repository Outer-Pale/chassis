# @outer-pale/chassis-testing

## 0.1.3

### Patch Changes

- Add the `none-internal` route kind, allowed only in a service named `edge-auth`, and `mintAccessToken` with RSA test keys for Keycloak-like tokens. `conformance()` skips token checks on `none-internal` routes with a stated reason.

## 0.1.2

### Patch Changes

- OpenAPI 3.1 export (`chassis openapi export`, `exportOpenApi`) with the platform Spectral ruleset shipped as `@outer-pale/chassis-http/contract/spectral.yaml`, the `contract` gates of `release.yml` (export and diff, oasdiff breaking, Spectral), and `conformance(service, { routes })` in chassis-testing with six named identity, Problem and deadline checks.
- a8a6f79: Internal-token verification in `http()` (a required `auth` option, `AuthSettings`, `InternalTokenClaims`, a frozen `request.caller`) and the test token minter and JWKS server in `chassis-testing`.

## 0.1.1

No changes in this release.

## 0.1.0

### Minor Changes

- First release: the eight chassis packages at 0.1.0.
