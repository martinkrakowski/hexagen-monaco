/**
 * Tolerant reads of the YAML config files, which are typed by a cast at load
 * time. Describing a config must never fail a run that the rules complete, so a
 * value of the wrong shape reads as empty here.
 */
export function asMapping(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

export function strings(value: unknown): string[] {
  return asList(value).filter((v): v is string => typeof v === "string");
}

/**
 * What an allow-list of `{ package, <values>: [...] }` entries grants to one
 * context, `*` entries included. A value of the wrong shape grants nothing: a
 * string would otherwise match by substring.
 */
export function grantsFor(
  allowlist: unknown,
  contextName: string,
  values: string,
): string[] {
  return asList(allowlist)
    .map(asMapping)
    .filter((entry) => entry.package === contextName || entry.package === "*")
    .flatMap((entry) => strings(entry[values]));
}
