import { migrationGates } from "@outer-pale/chassis-testing";
import { describe, expect, it } from "vitest";

// Released migrations must not change. Inside a git repository the gate compares against a ref: CI sets
// MIGRATIONS_BASE_REF to the branch the change merges into (for example origin/main); locally HEAD catches an edit
// to a migration that is already committed.
const baseRef = process.env["MIGRATIONS_BASE_REF"] ?? "HEAD";

describe("migration gates (MG-4)", () => {
  it("every migration passes squawk, additive-only, naming and the released-file check", () => {
    const result = migrationGates({ dir: "migrations", baseRef });
    expect(result.findings).toEqual([]);
  });
});
