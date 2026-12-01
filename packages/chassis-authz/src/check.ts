import { FINAL_REFUSAL, MESSAGE_CONTEXT } from "@outer-pale/chassis-events";
import type { MessageContext } from "@outer-pale/chassis-events";
import { ProblemException, problem } from "@outer-pale/chassis-http";
import type { Consistency, OpenFgaHttp } from "./openfga-http.js";
import { tupleFits } from "./openfga-http.js";

/** The object a check is about. `tenant` is the tenant of the row the service just read, compared before OpenFGA is asked. */
export interface ObjectRef {
  readonly type: string;
  readonly id: string;
  readonly tenant: string;
}

export interface DeclaredRelation {
  readonly type: string;
  readonly relation: string;
  readonly sensitive: boolean;
}

/** Longest a single check may take, whatever budget the request has left (OpenFGA's own request timeout is 3 s). */
const MAX_CHECK_MS = 3_000;
/** OpenFGA's default `maxChecksPerBatchCheck`. */
const BATCH_SIZE = 50;

interface Subject {
  readonly user: string;
  readonly tenant: string;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/**
 * Who a check is made for: the verified token's `sub` on a request, `ce_authid` in a message handler when the incoming
 * actor is a person. Nothing a caller passes can change it. `undefined` means deny without asking OpenFGA: no caller or
 * tenant, or a message whose actor is not a person (RESEARCH OQ-4).
 */
function subjectOf(ctx: object): Subject | undefined {
  const bag = ctx as Record<symbol, unknown> & { caller?: { sub?: unknown; tenant?: unknown } };
  const tenant = str(bag.caller?.tenant);
  if (tenant === undefined) return undefined;
  const message = bag[MESSAGE_CONTEXT] as MessageContext | undefined;
  if (message !== undefined) {
    return message.actor.type === "app_user" && str(message.actor.id) !== undefined ? { user: `user:${message.actor.id}`, tenant } : undefined;
  }
  const sub = str(bag.caller?.sub);
  return sub === undefined ? undefined : { user: `user:${sub}`, tenant };
}

/** Milliseconds left for a call: the request's deadline, else its edge budget, never more than `MAX_CHECK_MS`. */
function remainingMs(ctx: object): number {
  const bag = ctx as Record<symbol, unknown> & { budgetMs?: unknown };
  const deadline = bag[Symbol.for("chassis.deadline")];
  if (typeof deadline === "number") return Math.min(deadline - Date.now(), MAX_CHECK_MS);
  return typeof bag.budgetMs === "number" ? Math.min(bag.budgetMs, MAX_CHECK_MS) : MAX_CHECK_MS;
}

export interface Checks {
  can(ctx: object, relation: string, object: ObjectRef): Promise<boolean>;
  allowed(ctx: object, relation: string, objects: readonly ObjectRef[]): Promise<Map<string, boolean>>;
  which(ctx: object, relation: string, type: string): Promise<string[]>;
  /**
   * `can`, refusing with a 403 `forbidden` Problem. A refusal is audited first (once per actor, action and object per
   * minute, R-12); in a message handler the error also carries `Symbol.for("chassis.finalRefusal")`, so the record is
   * dropped as handled, not parked (D-11).
   */
  require(ctx: object, relation: string, object: ObjectRef): Promise<void>;
  /** Called by grant and revoke after they change a relationship in this request: later checks read at higher consistency and earlier answers are forgotten. */
  markWrite(ctx: object): void;
}

/**
 * `can`, `allowed` and `which`. No function takes a subject (design-checkpoint 4.6, R12-2). A relation not in `relations`
 * is a programmer error and throws. Each request's answers are remembered for that request only. The three denials that
 * make no call are: another tenant's object, a message actor that is not a person, and a request with no verified caller.
 */
/** Why a check was refused, as the refusal audit records it. */
export type RefusalReason = "denied" | "other-tenant" | "no-subject";

/** A refused check, handed to the refusal audit before the 403 is thrown. */
export interface Refused {
  readonly ctx: object;
  /** The window key's actor: the check's subject, else the message actor, else none. */
  readonly actor: string;
  readonly relation: string;
  /** `<type>:<id>`. */
  readonly object: string;
  readonly reason: RefusalReason;
}

function actorOf(ctx: object): string {
  const subject = subjectOf(ctx);
  if (subject !== undefined) return subject.user;
  const message = (ctx as Record<symbol, unknown>)[MESSAGE_CONTEXT] as MessageContext | undefined;
  return message === undefined ? "none" : `${message.actor.type}:${message.actor.id}`;
}

function reasonOf(ctx: object, object: ObjectRef): RefusalReason {
  const subject = subjectOf(ctx);
  if (subject === undefined) return "no-subject";
  return object.tenant === subject.tenant ? "denied" : "other-tenant";
}

export function createChecks(http: OpenFgaHttp, relations: readonly DeclaredRelation[], onRefused: (refused: Refused) => Promise<void> = async () => {}): Checks {
  const declared = new Map(relations.map((r) => [`${r.type}#${r.relation}`, r]));
  const memo = new WeakMap<object, Map<string, Promise<boolean>>>();
  const written = new WeakSet<object>();

  const declaration = (type: string, relation: string): DeclaredRelation => {
    const d = declared.get(`${type}#${relation}`);
    if (d === undefined) throw new Error(`relation "${relation}" on type "${type}" is not declared in authz({ relations }); declare it with its sensitivity`);
    return d;
  };
  const consistency = (ctx: object, d: DeclaredRelation): Consistency =>
    d.sensitive || written.has(ctx) ? "HIGHER_CONSISTENCY" : "MINIMIZE_LATENCY";

  const checks: Checks = {
    markWrite(ctx) {
      written.add(ctx);
      memo.delete(ctx);
    },

    async can(ctx, relation, object) {
      const d = declaration(object.type, relation);
      const subject = subjectOf(ctx);
      if (subject === undefined || object.tenant !== subject.tenant) return false;
      const tuple = { user: subject.user, relation, object: `${object.type}:${object.id}` };
      if (!tupleFits(tuple)) return false;
      let forRequest = memo.get(ctx);
      if (forRequest === undefined) {
        forRequest = new Map();
        memo.set(ctx, forRequest);
      }
      const key = `${relation}\u0000${tuple.object}`;
      const hit = forRequest.get(key);
      if (hit !== undefined) return hit;
      const pending = http.check(tuple, consistency(ctx, d), remainingMs(ctx));
      forRequest.set(key, pending);
      // A failed check is never remembered: the next ask tries again.
      pending.catch(() => forRequest.delete(key));
      return pending;
    },

    async require(ctx, relation, object) {
      if (await checks.can(ctx, relation, object)) return;
      await onRefused({ ctx, actor: actorOf(ctx), relation, object: `${object.type}:${object.id}`, reason: reasonOf(ctx, object) });
      const refusal = new ProblemException(problem("forbidden", 403));
      if ((ctx as Record<symbol, unknown>)[MESSAGE_CONTEXT] !== undefined) Object.assign(refusal, { [FINAL_REFUSAL]: true });
      throw refusal;
    },

    async allowed(ctx, relation, objects) {
      const out = new Map<string, boolean>();
      const subject = subjectOf(ctx);
      const toSend: { id: string; tuple: { user: string; relation: string; object: string } }[] = [];
      let level: Consistency = "MINIMIZE_LATENCY";
      for (const o of objects) {
        const d = declaration(o.type, relation);
        if (consistency(ctx, d) === "HIGHER_CONSISTENCY") level = "HIGHER_CONSISTENCY";
        out.set(o.id, false);
        if (subject === undefined || o.tenant !== subject.tenant) continue;
        const tuple = { user: subject.user, relation, object: `${o.type}:${o.id}` };
        if (tupleFits(tuple)) toSend.push({ id: o.id, tuple });
      }
      for (let i = 0; i < toSend.length; i += BATCH_SIZE) {
        const chunk = toSend.slice(i, i + BATCH_SIZE).map((c, n) => ({ ...c, correlation: `o${n}` }));
        const answers = await http.batchCheck(
          chunk.map((c) => ({ id: c.correlation, tuple: c.tuple })),
          level,
          remainingMs(ctx),
        );
        for (const c of chunk) out.set(c.id, answers.get(c.correlation) === true);
      }
      return out;
    },

    async which(ctx, relation, type) {
      const d = declaration(type, relation);
      const subject = subjectOf(ctx);
      if (subject === undefined) return [];
      const objects = await http.listObjects(subject.user, relation, type, consistency(ctx, d), remainingMs(ctx));
      return objects.map((o) => o.slice(type.length + 1));
    },
  };
  return checks;
}
