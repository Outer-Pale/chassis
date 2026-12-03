# Fixture service for release.yml (spec REQ-3.3, REQ-3.4). The build context is the repository root.
# The package token arrives only as the BuildKit secret "npm" and is never written to a layer.
ARG BASE_IMAGE=ghcr.io/outer-pale/chassis-base@sha256:c28435683f9605cf596c785ee8b142396a652a0198203772f6b9e1e03c23c1a4

FROM node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS build
WORKDIR /app
RUN npm install --global pnpm@12.25.1
COPY fixtures/svc/package.json fixtures/svc/pnpm-lock.yaml fixtures/svc/pnpm-workspace.yaml fixtures/svc/.npmrc ./
RUN --mount=type=secret,id=npm \
    printf '//npm.pkg.github.com/:_authToken=%s\n' "$(cat /run/secrets/npm)" > /tmp/npmrc \
    && NPM_CONFIG_USERCONFIG=/tmp/npmrc pnpm install --frozen-lockfile --prod \
    ; status=$? ; rm -f /tmp/npmrc ; exit $status
COPY fixtures/svc/src ./src

# BASE_IMAGE defaults to the chassis base image built and signed by base-image.yml from tag v0.1.8.
FROM ${BASE_IMAGE}
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/src ./src
CMD ["src/main.ts"]
