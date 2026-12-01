# @outer-pale/chassis-core

## 0.1.3

No changes in this release.

## 0.1.2

### Patch Changes

- OpenAPI 3.1 export (`chassis openapi export`, `exportOpenApi`) with the platform Spectral ruleset shipped as `@outer-pale/chassis-http/contract/spectral.yaml`, the `contract` gates of `release.yml` (export and diff, oasdiff breaking, Spectral), and `conformance(service, { routes })` in chassis-testing with six named identity, Problem and deadline checks.

## 0.1.1

### Patch Changes

- Chassis-core gains the service lifecycle, SIGTERM drain, `defineService`, the `chassis` command and `createLifecycle`. Chassis-http gains `http()`, the Fastify 5 preset with schema-checked routes, `/livez` and `/readyz` and a drain that waits for requests in progress.

## 0.1.0

### Minor Changes

- First release: the eight chassis packages at 0.1.0.
