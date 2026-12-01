import { createOutbound } from "@outer-pale/chassis-core";
import type { Outbound, OutboundSettingsType } from "@outer-pale/chassis-core";
import { ProblemException } from "@outer-pale/chassis-http";
import { startFakeOpenFga } from "@outer-pale/chassis-testing";
import type { FakeOpenFga } from "@outer-pale/chassis-testing";
import { authz } from "../src/index.js";
import type { Authz } from "../src/index.js";

export const KEY = "test-preshared-key";
export const STORE = "store-1";
export const MODEL = "model-1";

export const MODULE = `module sample
# comment
type sample_example
  relations
    define can_read: [user]
    define can_delete: [user]
`;

export const RELATIONS = [
  { type: "sample_example", relation: "can_read", sensitive: false },
  { type: "sample_example", relation: "can_delete", sensitive: true },
];

const target = { breaker: { threshold: 0.5, windowMs: 10_000, minimumRps: 2, halfOpenAfterMs: 5_000 }, bulkhead: 32, retries: 0 };

export interface Rig {
  fake: FakeOpenFga;
  outbound: Outbound;
  authz: Authz;
  stop(): Promise<void>;
}

/** A fake OpenFGA, an outbound client with an `openfga` target, and an `authz()` over them. */
export async function rig(options: { minimumRps?: number; tuples?: readonly (readonly [string, string, string])[] } = {}): Promise<Rig> {
  const fake = await startFakeOpenFga({ storeId: STORE, modelId: MODEL, presharedKey: KEY, tuples: options.tuples });
  const settings: OutboundSettingsType = {
    default: target,
    openfga: { ...target, breaker: { ...target.breaker, minimumRps: options.minimumRps ?? 2 } },
    permissions: target,
    edgeAuth: target,
  };
  const outbound = createOutbound({ targets: { openfga: { url: fake.url } }, settings, report: () => {} });
  const a = authz({
    service: "sample",
    outbound,
    settings: { url: fake.url, storeId: STORE, modelId: MODEL },
    key: KEY,
    relations: RELATIONS,
    model: "src/authz/model.fga",
    modelSource: MODULE,
  });
  return {
    fake,
    outbound,
    authz: a,
    stop: async () => {
      await outbound.close();
      await fake.stop();
    },
  };
}

/** A request as chassis-http leaves it after the token check. */
export const request = (sub = "P", tenant = "t1", extra: object = {}): object => ({ caller: { sub, client_id: "c", tenant }, budgetMs: 2_000, ...extra });

/** What a rejected promise threw, as the Problem it carries. */
export async function problemOf(p: Promise<unknown>): Promise<{ status: number; retryable: boolean; code: string }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ProblemException) return { status: e.problem.status, retryable: e.problem.retryable, code: e.problem.code };
    throw e;
  }
  throw new Error("expected a ProblemException, got a value");
}

export const obj = (id: string, tenant = "t1", type = "sample_example"): { type: string; id: string; tenant: string } => ({ type, id, tenant });
