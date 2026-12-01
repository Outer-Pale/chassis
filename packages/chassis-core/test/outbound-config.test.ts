import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Type from "typebox";
import { describe, expect, it } from "vitest";
import { OutboundSettings, describeConfig, loadConfig } from "../src/index.js";

const Schema = Type.Object({ name: Type.String(), outbound: OutboundSettings });

function file(): string {
  const dir = mkdtempSync(join(tmpdir(), "outbound-config-"));
  const path = join(dir, "config.yaml");
  writeFileSync(path, "name: sample\n");
  return path;
}

describe("outbound-config", () => {
  it("describe shows the openfga breaker and an env override applies", () => {
    const plain = loadConfig({ schema: Schema, file: file(), env: {}, secretsRoot: tmpdir() });
    const lines = describeConfig(plain);
    expect(lines).toContain('outbound.openfga.breaker.threshold = 0.5 (default)');
    expect(lines).toContain('outbound.openfga.breaker.minimumRps = 2 (default)');
    expect(lines).toContain('outbound.edgeAuth.bulkhead = 32 (default)');
    expect(lines).toContain('outbound.permissions.retries = 2 (default)');

    const over = loadConfig({
      schema: Schema,
      file: file(),
      env: { OUTBOUND__OPENFGA__BREAKER__THRESHOLD: "0.6", OUTBOUND__EDGE_AUTH__RETRIES: "1" },
      secretsRoot: tmpdir(),
    });
    expect(over.settings.outbound.openfga.breaker.threshold).toBe(0.6);
    expect(over.settings.outbound.edgeAuth.retries).toBe(1);
    expect(over.settings.outbound.permissions.breaker.threshold).toBe(0.5);
    expect(describeConfig(over)).toContain(
      "outbound.openfga.breaker.threshold = 0.6 (override from OUTBOUND__OPENFGA__BREAKER__THRESHOLD)",
    );
  });

  it("a value out of range is a configuration error", () => {
    expect(() =>
      loadConfig({ schema: Schema, file: file(), env: { OUTBOUND__DEFAULT__BREAKER__THRESHOLD: "2" }, secretsRoot: tmpdir() }),
    ).toThrow(/threshold/);
  });
});
