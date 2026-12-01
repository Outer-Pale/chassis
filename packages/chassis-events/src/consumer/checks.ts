import type { PlatformIndex } from "@outer-pale/chassis-core";
import type { Envelope } from "../envelope.js";
import { parseType } from "../identities.js";
import { EVENT_CODES, type EventCode } from "./codes.js";

const NAME = "[a-z][a-z0-9-]*";
const EV_TOPIC = new RegExp(`^ev\\.(${NAME})\\.(${NAME})$`);
const AUDIT_TOPIC = new RegExp(`^audit\\.(${NAME})$`);
const CMD_TOPIC = new RegExp(`^cmd\\.(${NAME})$`);

export type TopicForm =
  | { kind: "event"; service: string; aggregate: string }
  | { kind: "audit"; service: string }
  | { kind: "command"; target: string };

/** Splits a topic name into its form; `undefined` for a topic that is not `ev.<svc>.<agg>`, `audit.<svc>` or `cmd.<target>`. */
export function parseTopic(topic: string): TopicForm | undefined {
  let m = EV_TOPIC.exec(topic);
  if (m) return { kind: "event", service: m[1]!, aggregate: m[2]! };
  m = AUDIT_TOPIC.exec(topic);
  if (m) return { kind: "audit", service: m[1]! };
  m = CMD_TOPIC.exec(topic);
  if (m) return { kind: "command", target: m[1]! };
  return undefined;
}

export type SenderCheck = { ok: true } | { ok: false; code: EventCode };

/**
 * Step 1a (design checkpoint 4.2): is this record from who the topic says it is from, and does its type belong there?
 * Runs before any handler, inbox or parking step. A failing record is dropped, never handled.
 */
export function senderCheck(topic: string, envelope: Envelope, platformIndex?: PlatformIndex): SenderCheck {
  const form = parseTopic(topic);
  const type = parseType(envelope.type);
  if (form === undefined) return { ok: false, code: EVENT_CODES.typeMismatch };
  switch (form.kind) {
    case "event":
      if (envelope.source !== form.service) return { ok: false, code: EVENT_CODES.senderMismatch };
      if (type?.kind !== "event" || type.service !== form.service || type.aggregate !== form.aggregate) return { ok: false, code: EVENT_CODES.typeMismatch };
      return { ok: true };
    case "audit":
      if (envelope.source !== form.service) return { ok: false, code: EVENT_CODES.senderMismatch };
      if (type?.kind !== "audit" || type.service !== form.service) return { ok: false, code: EVENT_CODES.typeMismatch };
      return { ok: true };
    case "command":
      if (!(platformIndex?.senders[form.target] ?? []).includes(envelope.source)) return { ok: false, code: EVENT_CODES.undeclaredCommandSender };
      if (type?.kind !== "command" || type.target !== form.target) return { ok: false, code: EVENT_CODES.commandTargetMismatch };
      return { ok: true };
  }
}
