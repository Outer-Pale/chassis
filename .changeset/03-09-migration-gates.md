---
"@outer-pale/chassis-testing": patch
---

`migrationGates()` runs squawk on the enforced migration rules and checks that released files are unchanged, changes are additive, file names are `NNNN_<name>.sql` and a no-transaction file holds one statement (E06 MG-4).
