# Fixture service for release.yml (spec REQ-3.3, REQ-3.4). The build context is the repository root.
# The package token arrives only as the BuildKit secret "npm" and is never written to a layer.
ARG BASE_IMAGE=gcr.io/distroless/nodejs26-debian13:nonroot@sha256:a84242e747fbb5aaaa0180c273b6f7130ca34b3300082192ef58eea96089eb3c

FROM node:26-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS build
WORKDIR /app
RUN npm install --global pnpm@12.25.1
COPY fixtures/svc/package.json fixtures/svc/pnpm-lock.yaml fixtures/svc/pnpm-workspace.yaml fixtures/svc/.npmrc ./
RUN --mount=type=secret,id=npm \
    printf '//npm.pkg.github.com/:_authToken=%s\n' "$(cat /run/secrets/npm)" > /tmp/npmrc \
    && NPM_CONFIG_USERCONFIG=/tmp/npmrc pnpm install --frozen-lockfile --prod \
    ; status=$? ; rm -f /tmp/npmrc ; exit $status
COPY fixtures/svc/src ./src

# TODO(02-03): replace the default BASE_IMAGE above with ghcr.io/outer-pale/chassis-base@sha256:<digest>
# once the tag v0.1.0 has produced it (the upstream distroless digest stands in until then).
FROM ${BASE_IMAGE}
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/src ./src
CMD ["src/main.ts"]
