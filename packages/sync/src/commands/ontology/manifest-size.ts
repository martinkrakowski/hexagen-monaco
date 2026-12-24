import { promises as fs } from "node:fs";
import path from "node:path";
import yaml from "js-yaml";

/**
 * Most bytes the manifest may have for this command: `manifest.yaml` together
 * with every context, app and workspace-config file it points to. Far above
 * any hand-written manifest.
 */
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

/** The files an index manifest points to, as the manifest loader finds them. */
export function pointedFiles(manifest: unknown): string[] {
  if (typeof manifest !== "object" || manifest === null) return [];
  const { workspace_config, bounded_contexts, apps } = manifest as Record<
    string,
    unknown
  >;
  const entries = [bounded_contexts, apps].flatMap((list) =>
    Array.isArray(list) ? (list as unknown[]) : [],
  );
  return [
    workspace_config,
    ...entries.map((entry) => (entry as { file?: unknown } | null)?.file),
  ].filter((file): file is string => typeof file === "string");
}

/**
 * The reason the manifest under `root` is not read, or `null`. Sizes are
 * looked at before the file they belong to is parsed. A file that is missing
 * or does not parse is left to the manifest loader, which names it.
 */
export async function refuseLargeManifest(
  root: string,
): Promise<string | null> {
  const folder = path.join(root, ".architecture");
  let total = 0;
  const add = async (file: string): Promise<string | null> => {
    const shown = path.posix.join(".architecture", file);
    let stat;
    try {
      stat = await fs.stat(path.join(folder, file));
    } catch {
      return null;
    }
    if (!stat.isFile()) return `${shown} is not a regular file`;
    total += stat.size;
    return total > MAX_MANIFEST_BYTES
      ? `the manifest is too large: ${total} bytes up to and including ${shown}, the limit is ${MAX_MANIFEST_BYTES}`
      : null;
  };

  const refusal = await add("manifest.yaml");
  if (refusal !== null) return refusal;
  let manifest: unknown;
  try {
    manifest = yaml.load(
      await fs.readFile(path.join(folder, "manifest.yaml"), "utf8"),
    );
  } catch {
    return null;
  }
  for (const file of pointedFiles(manifest)) {
    const reason = await add(file);
    if (reason !== null) return reason;
  }
  return null;
}
