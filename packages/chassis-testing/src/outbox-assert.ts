/** A client that runs one query and returns its rows, as `pg` and Kysely's raw driver do. */
export interface OutboxQueryClient {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** The `admin(sql, db)` of {@link startTestPostgres}, which runs SQL as the superuser and returns the text output. */
export interface OutboxAdmin {
  admin(sql: string, database?: string): Promise<string>;
}

/** One row of a service's `chassis_outbox`, as the tests read it. Other columns are present under their own names. */
export interface OutboxRecord {
  readonly seq: number;
  readonly kind: string;
  readonly topic: string;
  readonly aggregatetype: string | null;
  readonly aggregateid: string;
  readonly type: string;
  readonly payload: unknown;
  readonly ce_aggregateversion: number | null;
  readonly [column: string]: unknown;
}

/** What `assertOutbox` expects of one row: `version` is `ce_aggregateversion`. Fields you leave out are not compared. */
export interface ExpectedOutbox {
  readonly type: string;
  readonly aggregateid?: string;
  readonly version?: number;
  readonly kind?: string;
  readonly topic?: string;
  readonly payload?: unknown;
}

const SELECT = "select * from chassis_outbox";

/**
 * Read a service's outbox rows ordered by `seq`. Pass a query client already connected to the service's database, or the
 * `admin` of `startTestPostgres` (the database is the service name with `-` as `_`). `afterSeq` skips rows already seen.
 * Imports no other chassis package, so a service's tests can use it with any writer (E7-C-16).
 */
export async function readOutbox(source: OutboxQueryClient | OutboxAdmin, service: string, options: { afterSeq?: number } = {}): Promise<OutboxRecord[]> {
  const after = options.afterSeq ?? 0;
  if ("query" in source) {
    const result = await source.query(`${SELECT} where seq > $1 order by seq`, [after]);
    return (result.rows as OutboxRecord[]).map((r) => ({ ...r, seq: Number(r.seq), ce_aggregateversion: r.ce_aggregateversion === null ? null : Number(r.ce_aggregateversion) }));
  }
  const text = await source.admin(
    `select coalesce(json_agg(t order by seq), '[]') from (${SELECT} where seq > ${Number(after)}) t`,
    service.replaceAll("-", "_"),
  );
  return JSON.parse(text === "" ? "[]" : text) as OutboxRecord[];
}

const line = (e: ExpectedOutbox | OutboxRecord, version: unknown): string => {
  const r = e as Record<string, unknown>;
  return `${String(r["type"])} aggregate=${String(r["aggregateid"] ?? "*")} version=${String(version ?? "*")}`;
};

/** Check that `rows` are exactly `expected`, in order. Throws an error that lists both sides when they differ. */
export function assertOutbox(rows: readonly OutboxRecord[], expected: readonly ExpectedOutbox[]): void {
  const problems: string[] = [];
  if (rows.length !== expected.length) problems.push(`expected ${expected.length} outbox rows, found ${rows.length}`);
  expected.forEach((want, i) => {
    const got = rows[i];
    if (got === undefined) return;
    const bad = (field: string, w: unknown, g: unknown): void => {
      problems.push(`row ${i + 1} ${field}: expected ${JSON.stringify(w)}, found ${JSON.stringify(g)}`);
    };
    if (got.type !== want.type) bad("type", want.type, got.type);
    if (want.aggregateid !== undefined && got.aggregateid !== want.aggregateid) bad("aggregateid", want.aggregateid, got.aggregateid);
    if (want.version !== undefined && got.ce_aggregateversion !== want.version) bad("version", want.version, got.ce_aggregateversion);
    if (want.kind !== undefined && got.kind !== want.kind) bad("kind", want.kind, got.kind);
    if (want.topic !== undefined && got.topic !== want.topic) bad("topic", want.topic, got.topic);
    if (want.payload !== undefined && JSON.stringify(got.payload) !== JSON.stringify(want.payload)) bad("payload", want.payload, got.payload);
  });
  if (problems.length > 0) {
    throw new Error(
      `outbox does not match:\n  ${problems.join("\n  ")}\nexpected:\n${expected.map((e) => `  ${line(e, e.version)}`).join("\n") || "  (none)"}\nfound:\n${rows.map((r) => `  ${line(r, r.ce_aggregateversion)}`).join("\n") || "  (none)"}`,
    );
  }
}
