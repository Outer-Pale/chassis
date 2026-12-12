import Type from "typebox";
import type { Static } from "typebox";

/** Settings of one outbound target. The defaults are finding S-1 and decision D-05. */
export const TargetSettings = Type.Object(
  {
    breaker: Type.Object(
      {
        threshold: Type.Number({
          default: 0.5,
          exclusiveMinimum: 0,
          maximum: 1,
          description: "The breaker opens when this share of the calls in the window, or more, fail.",
        }),
        windowMs: Type.Integer({ default: 10_000, minimum: 1, description: "Length of the sampling window." }),
        minimumRps: Type.Number({
          default: 2,
          minimum: 0,
          description: "2 per second over a 10 s window is S-1's 'at least 20 calls'.",
        }),
        halfOpenAfterMs: Type.Integer({ default: 5_000, minimum: 1, description: "How long the breaker stays open before one probe." }),
      },
      { default: {} },
    ),
    bulkhead: Type.Integer({ default: 32, minimum: 1, description: "Concurrent calls to the target; the next one is refused." }),
    retries: Type.Integer({ default: 2, minimum: 0, maximum: 5, description: "Retries after the first attempt, where a retry is safe." }),
  },
  { default: {} },
);
export type TargetSettingsType = Static<typeof TargetSettings>;

/**
 * Settings of the outbound client. The three targets the platform calls have fixed keys, so each one's values can be
 * overridden by name, for example `OUTBOUND__OPENFGA__BREAKER__THRESHOLD`. Any other target uses `default`.
 */
export const OutboundSettings = Type.Object(
  {
    default: TargetSettings,
    openfga: TargetSettings,
    permissions: TargetSettings,
    edgeAuth: TargetSettings,
  },
  { default: {} },
);
export type OutboundSettingsType = Static<typeof OutboundSettings>;

export const TARGET_DEFAULTS: TargetSettingsType = {
  breaker: { threshold: 0.5, windowMs: 10_000, minimumRps: 2, halfOpenAfterMs: 5_000 },
  bulkhead: 32,
  retries: 2,
};

const FIXED = new Set(["openfga", "permissions", "edgeAuth"]);

/** The settings for a target name: its own block when it has one (`edge-auth` is `edgeAuth`), else `default`. */
export function settingsFor(name: string, settings: OutboundSettingsType | undefined): TargetSettingsType {
  if (settings === undefined) return TARGET_DEFAULTS;
  const camel = name.replace(/-([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
  const key = FIXED.has(camel) ? (camel as "openfga" | "permissions" | "edgeAuth") : "default";
  return settings[key];
}
