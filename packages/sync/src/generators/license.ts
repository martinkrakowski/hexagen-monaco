import type { Manifest } from "../types/manifest.js";

/** Longest accepted `monorepo.license`; real SPDX expressions are far shorter. */
export const MAX_LICENSE_LENGTH = 256;

/**
 * The project's `license` for generated package.json files, from the optional
 * `monorepo.license` manifest key. `undefined` (key absent, blank, not a string
 * or longer than `MAX_LICENSE_LENGTH`) means no `license` field is written, as
 * before the key existed.
 */
export function resolveLicense(manifest: Manifest): string | undefined {
  const raw: unknown = manifest.monorepo?.license;
  if (typeof raw !== "string" || raw.length > MAX_LICENSE_LENGTH) {
    return undefined;
  }
  const license = raw.trim();
  return license.length > 0 ? license : undefined;
}

/**
 * Add `license` after the `private` line of a BUILT-IN package.json template's
 * output, keeping its indentation. Text, not a JSON reprint, so every other
 * byte stays as the template has it. Author-supplied templates are never passed
 * through here: they are written verbatim.
 */
export function insertLicense(
  packageJson: string,
  license: string | undefined,
): string {
  if (license === undefined) return packageJson;
  return packageJson.replace(
    /^([ \t]*)"private": true,$/m,
    (line: string, indent: string) =>
      `${line}\n${indent}"license": ${JSON.stringify(license)},`,
  );
}
