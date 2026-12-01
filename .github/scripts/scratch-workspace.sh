#!/usr/bin/env bash
# Turns a Copier copy of the template into a pnpm workspace that installs the published chassis packages.
# Usage: scratch-workspace.sh <workspace>; reads CHASSIS_VERSION. The caller runs `pnpm install` with a read token.
set -euo pipefail
cd "$1"
cat > package.json <<'JSON'
{"name":"scratch","private":true,"version":"0.0.0","type":"module","packageManager":"pnpm@12.25.1"}
JSON
cat > pnpm-workspace.yaml <<YAML
packages:
  - services/*
  - contracts/*
minimumReleaseAge: 4320
minimumReleaseAgeExclude:
  - "@outer-pale/*"
trustPolicy: no-downgrade
trustPolicyExclude:
  - "@outer-pale/*"
engineStrict: true
strictDepBuilds: true
allowBuilds:
  protobufjs: true
  ssh2: false
  cpu-features: false
catalog:
  "@outer-pale/chassis-authz": $CHASSIS_VERSION
  "@outer-pale/chassis-core": $CHASSIS_VERSION
  "@outer-pale/chassis-db": $CHASSIS_VERSION
  "@outer-pale/chassis-events": $CHASSIS_VERSION
  "@outer-pale/chassis-http": $CHASSIS_VERSION
  "@outer-pale/chassis-testing": $CHASSIS_VERSION
  "@outer-pale/chassis-tsconfig": $CHASSIS_VERSION
  "@outer-pale/chassis-eslint-config": $CHASSIS_VERSION
  "@types/node": ^26.0.0
  eslint: ^10.16.0
  kysely: 0.29.9
  kysely-codegen: 0.20.0
  pg: 8.23.1
  typebox: ^1.4.7
  typescript: ^5.9.0
  vitest: ^5.1.2
YAML
printf '@outer-pale:registry=https://npm.pkg.github.com\nengine-strict=true\n' > .npmrc
printf '**/node_modules\n.git\n' > .dockerignore
