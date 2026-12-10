---
"@outer-pale/chassis-core": patch
---

The service template's `copier.yml` moves to the repository root with `_subdirectory: template`, so Copier can read the template straight from a chassis git tag (`copier copy gh:Outer-Pale/chassis --vcs-ref v<version>`) and `copier update` can run in Setpiece's Renovate PRs (plan 07-12). The rendered files are unchanged.
