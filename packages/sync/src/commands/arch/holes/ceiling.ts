/**
 * The committed ceiling: how many holes a project accepts for now. It may only
 * go down. `--update-ceiling` writes a lower number and refuses a higher one;
 * `--base <ref>` catches a ceiling raised, or deleted, by hand.
 */
import { z } from "zod";

export const CEILING_REL = ".architecture/scaffold-ceiling.json";

const CeilingFile = z
  .object({
    schemaVersion: z.literal(1),
    ceiling: z.number().int().nonnegative(),
  })
  .strict();

/** The ceiling in the file's text. Throws with `where` on anything else. */
export function parseCeiling(text: string, where: string): number {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${where} is not valid JSON`);
  }
  const parsed = CeilingFile.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `${where} must be {"schemaVersion": 1, "ceiling": <whole number, 0 or more>}`,
    );
  }
  return parsed.data.ceiling;
}

export function serializeCeiling(ceiling: number): string {
  return `${JSON.stringify({ schemaVersion: 1, ceiling }, null, 2)}\n`;
}

/**
 * Why the ceiling may not stand against the one at the base, or null. No
 * ceiling at the base is the commit that introduces it: any number is accepted.
 */
export function ceilingRaised(
  current: number | null,
  base: number | null,
): string | null {
  if (base === null) return null;
  if (current === null) {
    return `${CEILING_REL} was removed; it was ${base} at the base, and the ceiling may only go down`;
  }
  return current > base
    ? `the ceiling was raised from ${base} to ${current}; it may only go down`
    : null;
}
