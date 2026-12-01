---
"@outer-pale/chassis-eslint-config": patch
---

chassis-eslint-config: three authorization lint rules. `@openfga/sdk` is refused everywhere; `@outer-pale/chassis-authz/write` is refused unless the linted package is named `permissions`; role, scope and group checks (`.roles`, `.groups`, `.scopes`, `realm_access`, `resource_access`, `.includes("admin")`) are refused in every service. The config is now also available as the `chassisConfig({ service })` factory; the default export reads the service name from `package.json`.
