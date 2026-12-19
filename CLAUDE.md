# chassis

The Setpiece service chassis: eight `@outer-pale/chassis-*` packages, the Copier service template and the reusable release workflow that every Setpiece service is built on (ADR 0002 in `Outer-Pale/set-piece-project`). The services built on it live in `Outer-Pale/set-piece-project`.

# Commands

Node 26 (`.node-version`) and pnpm via corepack. Run from the repo root.

- `pnpm install --frozen-lockfile`, then `pnpm build`, `pnpm test`, `pnpm check` (publint, attw, API Extractor). This is the `ci` workflow's order. The whole `ci` workflow must pass before a PR.
- Some tests start containers (testcontainers: Postgres 18, Kafka, OpenFGA). Run `docker info` first. If Docker is missing, say so, and don't count those tests as passed.
- A change to a public export changes `packages/*/etc/*.api.md`. Commit the regenerated report; `pnpm check` fails on an unreported export.
- A change under `template/` is checked by the `template-check` workflow (Copier, with a scratch workspace on a released chassis version). It installs a released chassis version from GitHub Packages and runs Copier 9.19.1, so it runs in CI, not locally.

# Where work happens

- Claude squash-merges its own PRs once CI is green. A review, when one is useful, is done by an agent. Never wait for Harry's review (Harry, 8 Dec 2026).
- PR and commit titles: `<type>(<phase or area>): <what> (<OUT-NNN>)`, for example `fix(events): … (OUT-198)`. Name the plan's sub-issue, not the phase parent: a merged PR that names an issue in its title marks it Done in Linear.

# Releasing

- Every package change carries a changeset (`pnpm changeset`). The release PR runs `pnpm changeset version`. All eight packages are a fixed group and move together.
- `publish` publishes on merge to `main` whatever version isn't on GitHub Packages yet. When a push publishes, `publish.yml`'s `tag` job tags that commit `vX.Y.Z` and builds the base image from the tag. Don't ask Harry for a tag. Cloud sessions can't push tags (the GitHub proxy rejects them); a missed old version is tagged by hand.
- After a release, every Setpiece phase branch moves to the new version together (Phases 2 and 3 must track the same version).

# Conventions

- Entry points export by name; `export *` fails CI.
- No TypeScript enums; CI refuses them.
- Internal-token verification has no off switch: no option or environment variable that disables, skips or bypasses it (REQ-4.4, enforced by a grep in CI).
- A new dependency with an install script must be listed in `allowBuilds` in `pnpm-workspace.yaml`, with a dated review note. Dependencies younger than 3 days are refused (`minimumReleaseAge: 4320`), with no exceptions here. `@outer-pale/*` is excluded only from `trustPolicy: no-downgrade`.
- Third-party GitHub Actions are pinned by full SHA, with the version in a comment.

# Gotchas

- CI refuses the retired name `augur` anywhere under `packages/`, and the permissions contract's old `@setpiece` package name anywhere in the repo: it is `@outer-pale/permissions-contract`.
- `template-check.yml` pins `CHASSIS_VERSION` in two jobs; bump both when the template needs a newer package.
