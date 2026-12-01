---
"@outer-pale/chassis-testing": patch
---

chassis-testing: `schemaGates({ dir, baseRef })` fails an edited published schema revision (against the merge-base tree in git), a breaking new revision (compared with every earlier revision of the type, by `compareRevisions`), an unknown keyword, a revision gap and a misnamed file.
