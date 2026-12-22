/**
 * The git and disk half of `hexagen arch diff --base`: both sides of every file
 * that differs between the base and the working tree. Whatever cannot be read
 * throws, and the command turns that into exit 2, never into "nothing changed".
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mergeSplitManifest } from "../../../loaders/index.js";
import { resolveEmissionDir } from "../../../domain/services/layer-dir-resolver.js";
import type { Manifest } from "../../../types/manifest.js";
import { git } from "../../shared/brownfield-sidecar.js";
import type { ChangedFile, ChangeSet, OwningPackage } from "./classify.js";

export interface CollectedChange {
  /** The commit compared against: where HEAD left the ref. */
  commit: string;
  set: ChangeSet;
  /** null when the project had no manifest at the base. */
  manifestBefore: Manifest | null;
  manifestAfter: Manifest;
}

const MANIFEST = ".architecture/manifest.yaml";

function must(root: string, args: string[]): string {
  const out = git(root, args);
  if (out === null) throw new Error(`git ${args[0]} failed in ${root}`);
  return out;
}
const list = (out: string): string[] => out.split("\0").filter(Boolean);

async function readOrNull(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw e;
  }
}

/** The manifest at the base, merged by the same loader as today's. */
async function manifestAt(
  baseFiles: ReadonlySet<string>,
  readBase: (rel: string) => string | null,
): Promise<Manifest | null> {
  if (!baseFiles.has(MANIFEST)) return null;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-arch-base-"));
  try {
    for (const rel of baseFiles) {
      if (!/^\.architecture\/.*\.ya?ml$/.test(rel)) continue;
      const target = path.join(dir, rel);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, readBase(rel) ?? "", "utf8");
    }
    return (await mergeSplitManifest(
      dir,
      path.join(dir, MANIFEST),
    )) as Manifest;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function portDirs(manifest: Manifest | null): ChangeSet["portDirs"] {
  const layers = manifest?.generator?.sync?.layers;
  return (manifest?.bounded_contexts ?? []).flatMap(({ name }) =>
    (["domain", "application"] as const).flatMap((layer) =>
      (["in", "out"] as const).map((direction) => ({
        dir: `packages/${name}/${resolveEmissionDir(layers, `${layer}/ports/${direction}`)}`,
        direction,
      })),
    ),
  );
}

export async function collectChange(
  root: string,
  ref: string,
): Promise<CollectedChange> {
  // The merge base, not the ref's tip: work that landed on the target branch in
  // the meantime is not part of this change.
  const commit = ref.startsWith("-")
    ? undefined
    : git(root, ["merge-base", ref, "HEAD"])?.trim();
  if (!commit) {
    throw new Error(
      `cannot find where HEAD left --base "${ref}"; a shallow clone must fetch the full history first`,
    );
  }
  // Every path below is relative to root, also when root is a subfolder of the
  // repository.
  const baseFiles = new Set(
    list(must(root, ["ls-tree", "-r", "-z", "--name-only", commit])),
  );
  const readBase = (rel: string): string | null =>
    baseFiles.has(rel) ? must(root, ["show", `${commit}:./${rel}`]) : null;

  const paths = new Set([
    ...list(
      must(root, [
        "diff",
        "--name-only",
        "--no-renames",
        "--no-ext-diff",
        "--relative",
        "-z",
        commit,
      ]),
    ),
    ...list(must(root, ["ls-files", "--others", "--exclude-standard", "-z"])),
  ]);
  const files: ChangedFile[] = [];
  for (const rel of [...paths].sort()) {
    files.push({
      path: rel,
      before: readBase(rel),
      after: await readOrNull(path.join(root, rel)),
    });
  }

  const packages = new Map<string, OwningPackage | null>();
  for (const { path: rel } of files) {
    for (
      let dir = path.posix.dirname(rel);
      !packages.has(dir);
      dir = path.posix.dirname(dir)
    ) {
      const manifest = path.posix.join(dir, "package.json");
      const before = readBase(manifest);
      const after = await readOrNull(path.join(root, manifest));
      packages.set(
        dir,
        before === null && after === null
          ? null
          : { dir: dir === "." ? "" : dir, before, after },
      );
    }
  }
  const ownerOf = (rel: string): OwningPackage | null => {
    for (let dir = path.posix.dirname(rel); ; dir = path.posix.dirname(dir)) {
      const found = packages.get(dir) ?? null;
      if (found !== null || dir === ".") return found;
    }
  };

  const manifestAfter = (await mergeSplitManifest(
    root,
    path.join(root, MANIFEST),
  )) as Manifest;
  const manifestBefore = files.some((f) => f.path.startsWith(".architecture/"))
    ? await manifestAt(baseFiles, readBase)
    : manifestAfter;
  return {
    commit,
    set: {
      files,
      ownerOf,
      portDirs: [...portDirs(manifestBefore), ...portDirs(manifestAfter)],
    },
    manifestBefore,
    manifestAfter,
  };
}
