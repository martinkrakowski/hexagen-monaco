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
