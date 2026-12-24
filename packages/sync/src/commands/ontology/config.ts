import { promises as fs } from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { err, ok, type Result } from "../../domain/result.js";
import type { Manifest } from "../../types/manifest.js";

/** The manifest's `ontology` key, resolved against the workspace root. */
export interface OntologyWorkspace {
  /** Workspace root with symlinks resolved; both paths below are under it. */
  root: string;
  /** Absolute path of the ontology source. */
  sourcePath: string;
  /** Workspace-relative source path, for messages. */
  source: string;
  /** Absolute path of the output folder; it may not exist yet. */
  outDirPath: string;
  /** Workspace-relative output folder, for messages. */
  outDir: string;
  /** Names of the contexts the manifest declares. */
  knownBoundedContexts: ReadonlySet<string>;
}

/** YAML without timestamps, binary or merge keys: only plain JSON-like data. */
export function parseOntologyYaml(text: string): unknown {
  return yaml.load(text, { schema: yaml.CORE_SCHEMA });
}

/**
 * The reason `target` cannot be used, or `null`. Every component below `root`
 * that exists must be a real directory (the last one may be anything but a
 * symlink), so the path cannot lead out of the workspace.
 */
export async function refuseSymlinkedPath(
  root: string,
  target: string,
): Promise<string | null> {
  const parts = path.relative(root, target).split(path.sep);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const shown = path.relative(root, current).split(path.sep).join("/");
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      return `${shown} cannot be read: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (stat.isSymbolicLink()) return `${shown} is a symbolic link`;
    if (index < parts.length - 1 && !stat.isDirectory()) {
      return `${shown} is not a folder`;
    }
  }
  return null;
}

/** Normalised workspace-relative form of a manifest path, or why it is refused. */
function normalizeRelative(key: string, value: unknown): Result<string, Error> {
  const refuse = (why: string): Result<string, Error> =>
    err(new Error(`ontology.${key} ${why}`));
  if (typeof value !== "string" || value.trim() === "") {
    return refuse("must be a non-empty path");
  }
  if (value.includes("\0") || value.includes("\\")) {
    return refuse("must use forward slashes and no NUL character");
  }
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) {
    return refuse("must be relative to the workspace root, not absolute");
  }
  if (/^[A-Za-z]:/.test(value)) return refuse("must not name a drive");
  if (value.split("/").includes("..")) return refuse('must not contain ".."');
  const normal = path.posix.normalize(value).replace(/\/$/, "");
  if (normal === ".") return refuse("must not be the workspace root itself");
  return ok(normal);
}

/**
 * Resolve the manifest's `ontology` key. `null` when the manifest has none.
 * `root` is resolved through symlinks first; below it none is followed.
 */
export async function resolveOntologyWorkspace(
  root: string,
  manifest: Manifest,
): Promise<Result<OntologyWorkspace | null, Error>> {
  const config = manifest.ontology;
  if (config === undefined) return ok(null);
  const source = normalizeRelative("source", config.source);
  if (!source.success) return source;
  const outDir = normalizeRelative("out_dir", config.out_dir);
  if (!outDir.success) return outDir;

  const realRoot = await fs.realpath(root);
  const sourcePath = path.join(realRoot, source.value);
  const outDirPath = path.join(realRoot, outDir.value);
  for (const [key, target] of [
    ["source", sourcePath],
    ["out_dir", outDirPath],
  ] as const) {
    const refusal = await refuseSymlinkedPath(realRoot, target);
    if (refusal !== null) {
      return err(new Error(`ontology.${key} refused: ${refusal}`));
    }
  }
  return ok({
    root: realRoot,
    sourcePath,
    source: source.value,
    outDirPath,
    outDir: outDir.value,
    knownBoundedContexts: new Set(
      (manifest.bounded_contexts ?? []).map((context) => context.name),
    ),
  });
}
