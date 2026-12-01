import type pg from "pg";

/** One connection lent by `db.session`, typed structurally so callers need no `pg` import. */
export interface SessionClient {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

/**
 * Check out one connection for the whole of `fn`. It goes back to the pool when `fn` returns; if `fn` throws it is
 * destroyed instead, which also drops any session lock it held.
 */
export function makeSession(pool: pg.Pool): <T>(fn: (client: SessionClient) => Promise<T>) => Promise<T> {
  return async (fn) => {
    const client = await pool.connect();
    let failure: Error | undefined;
    try {
      return await fn(client);
    } catch (e) {
      failure = e instanceof Error ? e : new Error(String(e));
      throw e;
    } finally {
      client.release(failure);
    }
  };
}
