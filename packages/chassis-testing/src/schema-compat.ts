/** Prefix of a reason that means the checker cannot compare the schema (fails closed). */
export const UNKNOWN_KEYWORD = "unknown keyword";

type Json = unknown;
type Schema = Record<string, Json>;

const IGNORED = new Set(["description", "title", "$schema", "$id"]);
const KNOWN = new Set([
  ...IGNORED,
  "type",
  "properties",
  "required",
  "items",
  "enum",
  "const",
  "anyOf",
  "format",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
  "additionalProperties",
]);

const isObject = (v: Json): v is Schema => typeof v === "object" && v !== null && !Array.isArray(v);
const same = (a: Json, b: Json): boolean => JSON.stringify(a) === JSON.stringify(b);
const types = (s: Schema): string[] | undefined => (s.type === undefined ? undefined : ([] as string[]).concat(s.type as string | string[]));

function unknownKeywords(s: Json, path: string, out: string[]): void {
  if (!isObject(s)) {
    out.push(`${UNKNOWN_KEYWORD}: ${path} is not an object schema`);
    return;
  }
  for (const k of Object.keys(s)) {
    if (!KNOWN.has(k) || (k === "additionalProperties" && s[k] !== true)) {
      out.push(`${UNKNOWN_KEYWORD} ${k} at ${path}`);
    }
  }
  if (isObject(s.properties)) for (const [k, v] of Object.entries(s.properties)) unknownKeywords(v, `${path}/properties/${k}`, out);
  if (s.items !== undefined) unknownKeywords(s.items, `${path}/items`, out);
  if (Array.isArray(s.anyOf)) s.anyOf.forEach((v, i) => unknownKeywords(v, `${path}/anyOf/${String(i)}`, out));
}

/** `reverse` is the second pass (old and new swapped): there a property missing from `next` is one the new revision added. */
function compare(old: Schema, next: Schema, path: string, out: string[], reverse = false): void {
  const ot = types(old);
  const nt = types(next);
  if (nt !== undefined && (ot === undefined || !ot.every((t) => nt.includes(t) || (t === "integer" && nt.includes("number"))))) {
    out.push(`${path}: type changed from ${JSON.stringify(old.type)} to ${JSON.stringify(next.type)}`);
  }

  const oldProps = isObject(old.properties) ? old.properties : {};
  const nextProps = isObject(next.properties) ? next.properties : {};
  for (const [k, ov] of Object.entries(oldProps)) {
    const nv = nextProps[k];
    if (nv === undefined) {
      if (!reverse) out.push(`${path}/properties/${k}: property removed or renamed`);
    } else if (isObject(ov) && isObject(nv)) compare(ov, nv, `${path}/properties/${k}`, out, reverse);
  }

  const oldReq = (Array.isArray(old.required) ? old.required : []) as string[];
  for (const r of (Array.isArray(next.required) ? next.required : []) as string[]) {
    if (!oldReq.includes(r)) out.push(`${path}: ${r} is newly required`);
  }

  if (next.enum !== undefined) {
    const oe = Array.isArray(old.enum) ? old.enum : undefined;
    const lost = oe === undefined ? ["(any value)"] : oe.filter((v) => !(next.enum as Json[]).some((n) => same(n, v)));
    if (lost.length > 0) out.push(`${path}: enum narrowed, no longer allows ${JSON.stringify(lost)}`);
  }
  for (const k of ["const", "format", "pattern"] as const) {
    if (next[k] !== undefined && !same(old[k], next[k])) out.push(`${path}: ${k} changed or added`);
  }
  for (const k of ["minimum", "minLength"] as const) {
    if (next[k] !== undefined && (typeof old[k] !== "number" || (next[k] as number) > old[k])) out.push(`${path}: ${k} raised or added`);
  }
  for (const k of ["maximum", "maxLength"] as const) {
    if (next[k] !== undefined && (typeof old[k] !== "number" || (next[k] as number) < old[k])) out.push(`${path}: ${k} lowered or added`);
  }

  if (isObject(old.items) && isObject(next.items)) compare(old.items, next.items, `${path}/items`, out, reverse);
  else if (isObject(next.items)) out.push(`${path}/items: items added`);

  if (Array.isArray(old.anyOf)) {
    const branches = Array.isArray(next.anyOf) ? next.anyOf : [];
    old.anyOf.forEach((ob, i) => {
      const ok = branches.some((nb) => {
        const r: string[] = [];
        if (isObject(ob) && isObject(nb)) compare(ob, nb, path, r, reverse);
        return r.length === 0 && isObject(ob) && isObject(nb);
      });
      if (!ok) out.push(`${path}/anyOf/${String(i)}: no compatible branch in the new revision`);
    });
  } else if (Array.isArray(next.anyOf)) {
    out.push(`${path}: anyOf added`);
  }
}

/**
 * Compare two revisions of one event type, structurally, within the keywords TypeBox emits
 * (ADR 0025: within a version only additions). Returns the reasons the new revision is not a
 * compatible addition, empty when it is. A schema outside the checked subset gives reasons that
 * start with "unknown keyword": the checker never passes what it cannot fully compare.
 * A new required property counts as breaking (RESEARCH A6, the conservative reading).
 *
 * Both directions are checked (skeleton review 03-09): the new revision must accept every payload the old one did, and
 * the old one, which a consumer may still validate with (design-checkpoint 4.2 step 1c), must accept every payload the
 * new one allows, apart from added optional properties (`additionalProperties` is always true). So a required property
 * made optional, a wider enum or type, or a raised `maxLength` is breaking too.
 */
export function compareRevisions(old: unknown, next: unknown): string[] {
  const out: string[] = [];
  unknownKeywords(old, "#", out);
  unknownKeywords(next, "#", out);
  if (out.length > 0) return [...new Set(out)];
  compare(old as Schema, next as Schema, "#", out);
  const back: string[] = [];
  compare(next as Schema, old as Schema, "#", back, true);
  // A type change the forward pass already named at a path is not reported twice (it shows in both directions).
  const named = new Set(out.filter((reason) => reason.includes(": type changed")).map((reason) => reason.slice(0, reason.indexOf(": "))));
  for (const reason of back) {
    if (reason.includes(": type changed") && named.has(reason.slice(0, reason.indexOf(": ")))) continue;
    out.push(`a reader on the old revision rejects it: ${reason}`);
  }
  return [...new Set(out)];
}
