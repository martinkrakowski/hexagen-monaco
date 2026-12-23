/**
 * Rules for the manifest values that become file or directory names.
 */
import type { Manifest } from "../../types/manifest.js";

/** Whether `name` can be used as one file or directory name. */
export function isPathSegment(name: string): boolean {
  return (
    name.length > 0 &&
    !name.includes("..") &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0") &&
    !name.startsWith(".")
  );
}

function entries(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((v) => typeof v === "object" && v !== null)
    : [];
}

/**
 * List the manifest values that become file names but are not a single name:
 * context, app and cross-context names, and the stub naming templates. Empty
 * when the manifest can be generated. For callers that receive a manifest
 * instead of reading their own project's; absent values are not reported.
 */
export function findInvalidManifestNames(manifest: Manifest): string[] {
  const invalid: string[] = [];
  const check = (label: string, value: unknown): void => {
    if (value === undefined || value === null || value === "") return;
    if (typeof value !== "string" || !isPathSegment(value)) invalid.push(label);
  };
  const checkNaming = (label: string, naming: unknown): void => {
    if (typeof naming !== "object" || naming === null) return;
    for (const [kind, template] of Object.entries(naming)) {
      check(`${label}.${kind}`, template);
    }
  };

  checkNaming(
    "generator.sync.stubs.naming",
    manifest.generator?.sync?.stubs?.naming,
  );
  entries(manifest.bounded_contexts).forEach((context, i) => {
    const label = `bounded_contexts[${i}]`;
    check(`${label}.name`, context.name);
    const generator = context.generator as
      | { stubs?: { naming?: unknown } }
      | null
      | undefined;
    checkNaming(`${label}.generator.stubs.naming`, generator?.stubs?.naming);
  });
  entries(manifest.apps).forEach((app, i) =>
    check(`apps[${i}].name`, app.name),
  );
  entries((manifest as { cross_context?: unknown }).cross_context).forEach(
    (edge, i) => {
      check(`cross_context[${i}].provider`, edge.provider);
      check(`cross_context[${i}].consumer`, edge.consumer);
    },
  );
  return invalid;
}
