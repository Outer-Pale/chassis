import { stringify } from "yaml";
import { sortKeys } from "./schema.js";
import type { DeclarationsV1 } from "./schema.js";
import type { RevisionSchema } from "../define-service.js";

type Doc = Record<string, unknown>;

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The AsyncAPI 3.1 document of a service with `events` (E7-S-5, C0012 S-2): a send channel per published
 * topic (`ev.<svc>.<aggregate>`, `audit.<svc>`), a receive channel per subscription topic, and a receive
 * operation on `cmd.<svc>` when commands are declared. Message payloads are the revision schemas.
 * `info.version` is always `1.0.0`: the contract's versions are the type names and revisions, not this document's.
 */
export function buildAsyncApi(declarations: DeclarationsV1, schemas: readonly RevisionSchema[]): Doc {
  const events = declarations.events;
  if (events === undefined) throw new Error(`${declarations.service.name} declares no events`);
  const svc = declarations.service.name;
  const payload = (type: string): Doc => {
    const s = schemas.filter((x) => x.type === type).sort((a, b) => b.rev - a.rev)[0];
    return s === undefined ? {} : { payload: structuredClone(s.schema) };
  };

  const channels: Record<string, Doc> = {};
  const operations: Record<string, Doc> = {};
  const channel = (topic: string): Doc => (channels[topic] ??= { address: topic, messages: {} });
  const message = (topic: string, type: string): void => {
    (channel(topic)["messages"] as Doc)[type] = { name: type, ...payload(type) };
  };
  const op = (id: string, action: "send" | "receive", topic: string, extra: Doc = {}): void => {
    operations[id] = { action, channel: { $ref: `#/channels/${topic}` }, ...extra };
  };

  for (const t of events.types) message(`ev.${svc}.${t.aggregate}`, t.type);
  for (const aggregate of [...new Set(events.types.map((t) => t.aggregate))].sort(byText)) {
    op(`publish.${aggregate}`, "send", `ev.${svc}.${aggregate}`);
  }
  if (events.audits.length > 0) {
    for (const a of events.audits) message(`audit.${svc}`, a.type);
    op(`publish.audit`, "send", `audit.${svc}`);
  }
  if (events.commands.length > 0) {
    for (const c of events.commands) message(`cmd.${svc}`, c.type);
    op(`receive.commands`, "receive", `cmd.${svc}`);
  }
  for (const sub of events.subscriptions) {
    // A subscription to the service's own command topic is the receive operation above, named by its subscriber.
    channel(sub.topic);
    op(`subscribe.${sub.subscriber}`, "receive", sub.topic, { summary: `${sub.mode} subscription` });
  }

  return sortKeys({
    asyncapi: "3.1.0",
    info: { title: `${svc} events`, version: "1.0.0" },
    channels,
    operations,
  }) as Doc;
}

/** The committed text: sorted keys, trailing newline, so CI can diff it. */
export function renderAsyncApi(declarations: DeclarationsV1, schemas: readonly RevisionSchema[]): string {
  return stringify(buildAsyncApi(declarations, schemas), { sortMapEntries: true });
}
