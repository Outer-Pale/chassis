import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";

/**
 * How the next calls fail: a 503, no answer at all, a 200 whose body is not JSON, or OpenFGA's 400 for a tuple the
 * model cannot hold (`invalid`).
 */
export type FakeOpenFgaFailure = "503" | "hang" | "malformed" | "invalid";

/** One call the fake received, whether or not it answered it. */
export interface FakeOpenFgaRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  /** The parsed JSON body, or the raw text when it did not parse, or `undefined` when empty. */
  readonly body: unknown;
}

export interface FakeOpenFgaOptions {
  readonly storeId: string;
  readonly modelId: string;
  /** The Bearer key a call must carry; any other call answers 401. */
  readonly presharedKey: string;
  /** Starting tuples as `[user, relation, object]`. */
  readonly tuples?: readonly (readonly [string, string, string])[];
}

/** A fake OpenFGA over `node:http`: decides by direct tuple membership only (no rewrites), so a test passing here proves the client, not the model. `read` takes a full tuple key only. */
export interface FakeOpenFga {
  readonly url: string;
  /** Add a tuple. */
  allow(user: string, relation: string, object: string): void;
  /** Remove a tuple. */
  revoke(user: string, relation: string, object: string): void;
  /** Every call so far, in order. */
  requests(): readonly FakeOpenFgaRequest[];
  /** Make the next `n` calls fail as `kind` says. */
  failNext(n: number, kind: FakeOpenFgaFailure): void;
  stop(): Promise<void>;
}

interface TupleKey {
  user?: string;
  relation?: string;
  object?: string;
}

const key = (user: string, relation: string, object: string): string => JSON.stringify([user, relation, object]);

/** Starts the fake on an ephemeral port on 127.0.0.1. It does not keep the process alive. */
export async function startFakeOpenFga(options: FakeOpenFgaOptions): Promise<FakeOpenFga> {
  const tuples = new Set<string>((options.tuples ?? []).map(([u, r, o]) => key(u, r, o)));
  const log: FakeOpenFgaRequest[] = [];
  const sockets = new Set<Socket>();
  let failures: { remaining: number; kind: FakeOpenFgaFailure } = { remaining: 0, kind: "503" };
  const base = `/stores/${options.storeId}`;

  const json = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const has = (t: TupleKey): boolean => tuples.has(key(t.user ?? "", t.relation ?? "", t.object ?? ""));

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body: unknown;
      let parseError = false;
      if (text !== "") {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
          parseError = true;
        }
      }
      const path = req.url ?? "";
      log.push({ method: req.method ?? "", path, headers: req.headers, body });

      if (failures.remaining > 0) {
        failures.remaining -= 1;
        if (failures.kind === "hang") return;
        if (failures.kind === "malformed") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{not json");
          return;
        }
        if (failures.kind === "invalid") {
          json(res, 400, { code: "invalid_tuple", message: "Invalid tuple 'x'. Reason: injected invalid tuple" });
          return;
        }
        json(res, 503, { code: "service_unavailable", message: "injected failure" });
        return;
      }
      if (req.headers.authorization !== `Bearer ${options.presharedKey}`) {
        json(res, 401, { code: "unauthenticated", message: "missing or wrong key" });
        return;
      }
      if (req.method === "GET" && path === base) {
        json(res, 200, { id: options.storeId, name: "fake" });
        return;
      }
      if (req.method !== "POST" || parseError || typeof body !== "object" || body === null) {
        json(res, 400, { code: "invalid_input", message: "a JSON object body is required" });
        return;
      }
      const b = body as Record<string, unknown>;

      if (path === `${base}/check`) {
        json(res, 200, { allowed: has((b.tuple_key ?? {}) as TupleKey) });
      } else if (path === `${base}/batch-check`) {
        const result: Record<string, { allowed: boolean }> = {};
        for (const c of (b.checks ?? []) as { tuple_key?: TupleKey; correlation_id?: string }[]) {
          if (c.correlation_id !== undefined) result[c.correlation_id] = { allowed: has(c.tuple_key ?? {}) };
        }
        json(res, 200, { result });
      } else if (path === `${base}/list-objects`) {
        const type = String(b.type ?? "");
        const objects: string[] = [];
        for (const k of tuples) {
          const [user, relation, object] = JSON.parse(k) as [string, string, string];
          if (user === b.user && relation === b.relation && object.startsWith(`${type}:`)) objects.push(object);
        }
        json(res, 200, { objects });
      } else if (path === `${base}/read`) {
        const t = (b.tuple_key ?? {}) as TupleKey;
        json(res, 200, { tuples: has(t) ? [{ key: { user: t.user, relation: t.relation, object: t.object } }] : [], continuation_token: "" });
      } else if (path === `${base}/write`) {
        const writes = ((b.writes as { tuple_keys?: TupleKey[] } | undefined)?.tuple_keys ?? []);
        const deletes = ((b.deletes as { tuple_keys?: TupleKey[] } | undefined)?.tuple_keys ?? []);
        for (const t of writes) tuples.add(key(t.user ?? "", t.relation ?? "", t.object ?? ""));
        for (const t of deletes) tuples.delete(key(t.user ?? "", t.relation ?? "", t.object ?? ""));
        json(res, 200, {});
      } else {
        json(res, 404, { code: "not_found", message: "no such fake route" });
      }
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  server.unref();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    allow: (u, r, o) => void tuples.add(key(u, r, o)),
    revoke: (u, r, o) => void tuples.delete(key(u, r, o)),
    requests: () => [...log],
    failNext: (n, kind) => {
      failures = { remaining: n, kind };
    },
    stop: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
