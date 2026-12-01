/** What {@link defineAggregate} takes: the aggregate's type name and its table. */
export interface AggregateSpec {
  /** The aggregate type, for example `example`. */
  readonly type: string;
  /** The table holding one row per aggregate, with `tenant_id`, `id` and `version` columns. */
  readonly table: string;
}

/** A versioned aggregate: one table, rows keyed by `(tenant_id, id)` with a `version` that counts changes. */
export type Aggregate = Readonly<AggregateSpec>;

/** Describe an aggregate for `trx.change` and `trx.delete`. The descriptor is frozen. */
export function defineAggregate(spec: AggregateSpec): Aggregate {
  if (spec.type === "" || spec.table === "") throw new Error("defineAggregate needs a type and a table");
  return Object.freeze({ type: spec.type, table: spec.table });
}
