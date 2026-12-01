const NAME = /^[a-z][a-z0-9-]*$/;
const SCHEMA_BASE = /^https?:\/\/.*[^/]$/;

function name(what: string, value: string): string {
  if (!NAME.test(value)) throw new Error(`${what} "${value}" must match ${NAME.source}`);
  return value;
}

function major(value: number): number {
  if (!Number.isInteger(value) || value < 1) throw new Error(`major version must be an integer of 1 or more, got ${value}`);
  return value;
}

/** `<service>.<aggregate>.<verb>.v<major>`. The aggregate `audit` is reserved for audit records. */
export function eventType(service: string, aggregate: string, verb: string, majorVersion: number): string {
  name("service", service);
  if (name("aggregate", aggregate) === "audit") throw new Error('aggregate "audit" is reserved for audit records');
  name("verb", verb);
  return `${service}.${aggregate}.${verb}.v${major(majorVersion)}`;
}

/** `<target>.<command>.v<major>`. */
export function commandType(target: string, command: string, majorVersion: number): string {
  name("target", target);
  name("command", command);
  return `${target}.${command}.v${major(majorVersion)}`;
}

/** `<service>.audit.<action>.v<major>`. */
export function auditType(service: string, action: string, majorVersion: number): string {
  name("service", service);
  name("action", action);
  return `${service}.audit.${action}.v${major(majorVersion)}`;
}

export type ParsedType =
  | { kind: "event"; service: string; aggregate: string; verb: string; major: number }
  | { kind: "command"; target: string; command: string; major: number }
  | { kind: "audit"; service: string; action: string; major: number };

/** Splits a `ce_type` back into its parts; `undefined` when it is not one of the three formats. */
export function parseType(ceType: string): ParsedType | undefined {
  const parts = ceType.split(".");
  const last = parts.at(-1) ?? "";
  const m = /^v([1-9][0-9]*)$/.exec(last);
  if (!m || !parts.slice(0, -1).every((p) => NAME.test(p))) return undefined;
  const majorVersion = Number(m[1]);
  if (parts.length === 3) return { kind: "command", target: parts[0]!, command: parts[1]!, major: majorVersion };
  if (parts.length === 4) {
    if (parts[1] === "audit") return { kind: "audit", service: parts[0]!, action: parts[2]!, major: majorVersion };
    return { kind: "event", service: parts[0]!, aggregate: parts[1]!, verb: parts[2]!, major: majorVersion };
  }
  return undefined;
}

/** `<schemaBase>/<service>/<ce_type>/<rev>.json`, the revision the payload was validated against. */
export function ceDataschema(schemaBase: string, service: string, ceType: string, rev: number): string {
  if (!SCHEMA_BASE.test(schemaBase)) throw new Error(`schemaBase "${schemaBase}" must be an http(s) URL with no trailing slash`);
  name("service", service);
  if (!parseType(ceType)) throw new Error(`"${ceType}" is not a ce_type`);
  return `${schemaBase}/${service}/${ceType}/${major(rev)}.json`;
}

/** `ev.<service>.<aggregate>`. The chassis sets the topic; no caller supplies one. */
export function eventTopic(service: string, aggregate: string): string {
  name("service", service);
  if (name("aggregate", aggregate) === "audit") throw new Error('aggregate "audit" is reserved for audit records');
  return `ev.${service}.${aggregate}`;
}

/** `audit.<service>`. */
export function auditTopic(service: string): string {
  return `audit.${name("service", service)}`;
}

/** `cmd.<target>`. */
export function commandTopic(target: string): string {
  return `cmd.${name("target", target)}`;
}
