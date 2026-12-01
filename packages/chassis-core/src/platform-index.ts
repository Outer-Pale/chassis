import { readFileSync } from "node:fs";
import Type, { type Static } from "typebox";
import Value from "typebox/value";

/** Where the generator mounts platform/index.json, read-only (D-23). Override with the setting `platform.index`. */
export const PLATFORM_INDEX_PATH = "/etc/chassis/platform/index.json";

const PlatformIndexSchema = Type.Object(
  {
    tenants: Type.Array(Type.String()),
    /** Per service: the services it accepts commands from. */
    senders: Type.Record(Type.String(), Type.Array(Type.String())),
    /** Per service: the types it owns. Empty until Phase 5. */
    ownedTypes: Type.Record(Type.String(), Type.Array(Type.String())),
  },
  { additionalProperties: false },
);

/** The generated platform index. */
export type PlatformIndex = Static<typeof PlatformIndexSchema>;

/** Reads and validates the platform index. Throws naming the path when it is missing or malformed. */
export function readPlatformIndex(options: { path?: string } = {}): PlatformIndex {
  const path = options.path ?? PLATFORM_INDEX_PATH;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`platform index ${path} cannot be read: ${(e as Error).message}`);
  }
  if (!Value.Check(PlatformIndexSchema, parsed)) {
    throw new Error(`platform index ${path} is malformed`);
  }
  return parsed;
}
