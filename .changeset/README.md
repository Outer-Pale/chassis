# Changesets

All eight `@outer-pale/chassis-*` packages are one fixed group: a release gives them all the same version.
Add a changeset with `pnpm changeset`, then run `pnpm changeset version` and commit the result in the same PR.
Merging to `main` runs `.github/workflows/publish.yml`, which publishes any version not yet on the registry.
