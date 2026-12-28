/** One relation a model module defines, on a type it defines or extends. */
export interface ModuleRelation {
  readonly type: string;
  readonly relation: string;
}

/**
 * Reads the types and relations a service's `.fga` module defines: `type <name>` and `extend type <name>` lines, and the
 * `define <relation>:` lines under them. Comments (`#`) and blank lines are skipped. It is not a parser of the whole
 * language; it exists only so start-up can compare the module with the declared relations (D-10, E08 R7c).
 */
export function readModuleRelations(source: string): ModuleRelation[] {
  const found: ModuleRelation[] = [];
  let type: string | undefined;
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (line === "") continue;
    const t = /^(?:extend\s+)?type\s+([A-Za-z0-9_-]+)$/.exec(line);
    if (t !== null) {
      type = t[1];
      continue;
    }
    const d = /^define\s+([A-Za-z0-9_-]+)\s*:/.exec(line);
    if (d !== null && type !== undefined) found.push({ type, relation: d[1] as string });
  }
  return found;
}

/**
 * The problems between a module and the declared relations: each one a line, empty when they agree. A declared relation
 * may come from the base module instead; the base's other relations need no declaration.
 */
export function compareModule(module: readonly ModuleRelation[], declared: readonly ModuleRelation[], base: readonly ModuleRelation[]): string[] {
  const key = (r: ModuleRelation): string => `${r.type}#${r.relation}`;
  const defined = new Set([...module, ...base].map(key));
  const inDeclared = new Set(declared.map(key));
  const problems: string[] = [];
  for (const r of module) {
    if (!inDeclared.has(key(r))) problems.push(`the model defines ${key(r)}, which is not declared with its sensitivity`);
  }
  for (const r of declared) {
    if (!defined.has(key(r))) problems.push(`${key(r)} is declared but the model does not define it`);
  }
  return problems;
}
