import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createOutbound, serviceTokens } from "../src/index.js";
import type { Outbound } from "../src/index.js";

const SECRET = "s3cr3t-client-value";

interface Seen {
  method: string;
  url: string;
  authorization: string | undefined;
  body: unknown;
}

let server: Server | undefined;
let outbound: Outbound | undefined;

async function rig(answer: (n: number) => { status: number; body: unknown }) {
  const seen: Seen[] = [];
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
      });
      const a = answer(seen.length);
      res.writeHead(a.status, { "content-type": "application/json" }).end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  outbound = createOutbound({
    targets: { edgeAuth: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } },
    report: () => {},
  });
  let t = 1_000_000;
  const tokens = serviceTokens({ outbound, service: "sample", secret: SECRET, now: () => t });
  return { seen, tokens, advance: (ms: number) => void (t += ms) };
}

afterEach(async () => {
  await outbound?.close();
  await new Promise<void>((resolve) => (server === undefined ? resolve() : (server.closeAllConnections(), server.close(() => resolve()))));
  server = undefined;
  outbound = undefined;
});

const ok = (n: number) => ({ status: 200, body: { access_token: `tok-${n}`, token_type: "Bearer", expires_in: 60 } });

describe("token-source", () => {
  it("token-basic-and-body: POST /v1/service-tokens with Basic and { audience, tenant }", async () => {
    const { seen, tokens } = await rig(ok);
    expect(await tokens.get("permissions", "t1")).toBe("tok-1");
    expect(seen).toEqual([
      {
        method: "POST",
        url: "/v1/service-tokens",
        authorization: `Basic ${Buffer.from(`sample:${SECRET}`).toString("base64")}`,
        body: { audience: "permissions", tenant: "t1" },
      },
    ]);
  });

  it("token-cached: two calls within the token's life make one request", async () => {
    const { seen, tokens, advance } = await rig(ok);
    const a = await tokens.get("permissions", "t1");
    advance(50_000);
    const b = await tokens.get("permissions", "t1");
    expect(a).toBe(b);
    expect(seen.length).toBe(1);
  });

  it("token-per-tenant: another tenant makes a second request", async () => {
    const { seen, tokens } = await rig(ok);
    await tokens.get("permissions", "t1");
    expect(await tokens.get("permissions", "t2")).toBe("tok-2");
    expect(seen.length).toBe(2);
  });

  it("token-refreshed: after exp minus 5 s a new request is made", async () => {
    const { seen, tokens, advance } = await rig(ok);
    await tokens.get("permissions", "t1");
    advance(54_999);
    await tokens.get("permissions", "t1");
    expect(seen.length).toBe(1);
    advance(2);
    expect(await tokens.get("permissions", "t1")).toBe("tok-2");
    expect(seen.length).toBe(2);
  });

  it("token-refusal-surfaces: a 401 surfaces as an error naming the audience, not the secret", async () => {
    const { tokens } = await rig(() => ({ status: 401, body: { status: 401 } }));
    const error = await tokens.get("permissions", "t1").catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('"permissions"');
    expect((error as Error).message).toContain("401");
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(SECRET);
    expect((error as Error).message).not.toContain(Buffer.from(`sample:${SECRET}`).toString("base64"));
  });
});
