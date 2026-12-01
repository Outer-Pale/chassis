import { randomBytes } from "node:crypto";

/** The OpenFGA v1.23.0 image, by index digest, never by a moving tag (K-6, D-32). */
const OPENFGA_IMAGE = "openfga/openfga@sha256:2a1b4ef95f2f27e6d420f11cf14390b4f537e699de8d18b6a07d8b355e11cf02";

/** A running OpenFGA server (memory datastore, preshared key) for authorization tests. */
export interface TestOpenFga {
  /** Base URL of the HTTP API, for `authz.url`. */
  readonly url: string;
  /** The preshared key the server requires as `Authorization: Bearer <key>`. */
  readonly presharedKey: string;
  /** Create a store and return its id. */
  createStore(name: string): Promise<string>;
  /** Write an authorization model (the JSON form: `schema_version`, `type_definitions`) and return its id. */
  writeModel(storeId: string, model: unknown): Promise<string>;
  stop(): Promise<void>;
}

/**
 * Start `openfga/openfga` v1.23.0 as a plain `GenericContainer` (no `@testcontainers/openfga` module exists), on the
 * memory datastore with a preshared key. With no container runtime this throws: the suites that need it fail, they are
 * never skipped (C0010 10.8). testcontainers is imported here, not at the top.
 */
export async function startTestOpenFga(options: { presharedKey?: string } = {}): Promise<TestOpenFga> {
  const { GenericContainer, Wait } = await import("testcontainers");
  const presharedKey = options.presharedKey ?? randomBytes(16).toString("hex");
  const container = await new GenericContainer(OPENFGA_IMAGE)
    .withCommand(["run"])
    .withEnvironment({
      OPENFGA_DATASTORE_ENGINE: "memory",
      OPENFGA_AUTHN_METHOD: "preshared",
      OPENFGA_AUTHN_PRESHARED_KEYS: presharedKey,
    })
    .withExposedPorts(8080)
    .withWaitStrategy(Wait.forHttp("/healthz", 8080))
    .withStartupTimeout(120_000)
    .start();
  const url = `http://${container.getHost()}:${container.getMappedPort(8080)}`;

  const post = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
    const response = await fetch(`${url}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${presharedKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`OpenFGA ${path} answered ${response.status}: ${text}`);
    return JSON.parse(text) as Record<string, unknown>;
  };

  return {
    url,
    presharedKey,
    createStore: async (name) => String((await post("/stores", { name })).id),
    writeModel: async (storeId, model) => String((await post(`/stores/${storeId}/authorization-models`, model)).authorization_model_id),
    stop: async () => {
      await container.stop();
    },
  };
}
