import { promises as fs } from "node:fs";
import path from "node:path";
import { loadManifest } from "../../manifest-service.js";
import { safeReadBytes } from "../observe/imports/safe-read.js";
import { findProjectRoot } from "../shared/project-root.js";
import {
  writeFileExclusive,
  writeFileReplace,
} from "../shared/sidecar-write.js";
import {
  parseOntologyYaml,
  refuseSymlinkedPath,
  resolveOntologyWorkspace,
  type OntologyWorkspace,
} from "./config.js";
import { refuseLargeManifest } from "./manifest-size.js";

export interface OntologyGenerateOptions {
  /** Where to look for the project; defaults to cwd, searched upward. */
  root?: string;
  dryRun?: boolean;
  /** Also replace files that do not carry the generated comment. */
  force?: boolean;
}

export type OntologyFileAction = "create" | "update" | "unchanged";

export interface OntologyGenerateOutcome {
  /** 0 done (or previewed), 1 an existing file was refused, 2 could not run. */
  exitCode: 0 | 1 | 2;
  /** Planned files on exit 0 with `dryRun`, otherwise the files dealt with. */
  files: { path: string; action: OntologyFileAction }[];
  /** Files that stopped the run; nothing was written. */
  refused: { path: string; reason: string }[];
  /** Why the run could not start or finish; `null` on exit 0 and 1. */
  reason: string | null;
}

/** Larger than any output of a source within the codec's size limit. */
const MAX_EXISTING_BYTES = 64 * 1024 * 1024;

interface PlannedFile {
  path: string;
  target: string;
  content: string;
  action: OntologyFileAction;
  /** What the file held when it was checked; `null` when it did not exist. */
  checked: Buffer | null;
}

type Decision = Pick<PlannedFile, "action" | "checked"> | { refusal: string };

const messageOf = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

const couldNotRun = (
  reason: string,
  files: OntologyGenerateOutcome["files"] = [],
): OntologyGenerateOutcome => ({ exitCode: 2, files, refused: [], reason });

async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

/**
 * Whether both paths name one file. The names can differ: a file system that
 * ignores case, or a hard link.
 */
async function isSameFile(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all(
    [a, b].map((file) => fs.lstat(file, { bigint: true })),
  );
  return left?.dev === right?.dev && left?.ino === right?.ino;
}

/** What to do with one emitted file, or the reason it may not be written. */
async function planFile(
  workspace: OntologyWorkspace,
  target: string,
  content: string,
  force: boolean,
  isGenerated: (content: string) => boolean,
): Promise<Decision> {
  const symlink = await refuseSymlinkedPath(workspace.root, target);
  if (symlink !== null) return { refusal: symlink };
  if (!(await exists(target))) return { action: "create", checked: null };
  if (await isSameFile(target, workspace.sourcePath)) {
    return { refusal: "is the ontology source itself" };
  }
  const current = await safeReadBytes(target, MAX_EXISTING_BYTES);
  if (!current.ok) {
    return {
      refusal:
        current.why === "too-large"
          ? "is too large to compare"
          : "is not a readable regular file",
    };
  }
  if (current.bytes.equals(Buffer.from(content, "utf8"))) {
    return { action: "unchanged", checked: current.bytes };
  }
  if (!force && !isGenerated(current.bytes.toString("utf8"))) {
    return {
      refusal:
        "has no generated comment on its first line; use --force to replace it",
    };
  }
  return { action: "update", checked: current.bytes };
}

async function writePlanned(
  workspace: OntologyWorkspace,
  file: PlannedFile,
): Promise<void> {
  const guard = async (): Promise<void> => {
    const refusal = await refuseSymlinkedPath(workspace.root, file.target);
    if (refusal !== null) throw new Error(refusal);
    if (file.checked === null) return;
    // The decision to replace was made on this content, so it must still be it.
    const now = await safeReadBytes(file.target, MAX_EXISTING_BYTES);
    if (!now.ok || !now.bytes.equals(file.checked)) {
      throw new Error("it changed while the command was running");
    }
  };
  await guard();
  if (file.action === "create") {
    // Never replaces: a file that appeared since the plan makes this fail.
    await writeFileExclusive(file.target, file.content, guard);
  } else {
    await writeFileReplace(file.target, file.content, guard);
  }
}

/**
 * Why the file just written is not in place, or `null`. The check before the
 * write and the write itself are separate steps, so a folder moved between
 * them is only seen here.
 */
async function checkWritten(
  workspace: OntologyWorkspace,
  file: PlannedFile,
): Promise<string | null> {
  const symlink = await refuseSymlinkedPath(workspace.root, file.target);
  if (symlink !== null) return symlink;
  try {
    const [outDir, written] = await Promise.all([
      fs.realpath(workspace.outDirPath),
      fs.realpath(file.target),
    ]);
    const below = path.relative(outDir, written);
    if (below.split(path.sep)[0] === ".." || path.isAbsolute(below)) {
      return `it is not inside ${workspace.outDir}`;
    }
  } catch (e) {
    return messageOf(e);
  }
  const now = await safeReadBytes(file.target, MAX_EXISTING_BYTES);
  if (!now.ok) return "it is not a readable regular file";
  return now.bytes.equals(Buffer.from(file.content, "utf8"))
    ? null
    : "it does not hold the generated content";
}

/** The project's ontology workspace, searched upward from `root`. */
export async function openOntologyWorkspace(
  root?: string,
): Promise<{ workspace: OntologyWorkspace } | { reason: string }> {
  const from = path.resolve(root ?? process.cwd());
  const found = findProjectRoot(from);
  if (found === null) {
    return { reason: `no .architecture/manifest.yaml found from ${from}` };
  }
  const tooLarge = await refuseLargeManifest(found);
  if (tooLarge !== null) return { reason: tooLarge };
  const manifest = await loadManifest(found);
  if (!manifest.success) {
    return { reason: `manifest: ${manifest.error.message}` };
  }
  const resolved = await resolveOntologyWorkspace(found, manifest.value);
  if (!resolved.success) return { reason: resolved.error.message };
  if (resolved.value === null) {
    return {
      reason:
        "the manifest has no `ontology` key; add `ontology: { source, out_dir }`",
    };
  }
  return { workspace: resolved.value };
}

/**
 * Write the files generated from the manifest's ontology into its output
 * folder. The whole set is checked first, so one refused file means nothing is
 * written. Never deletes a file and never throws.
 */
export async function runOntologyGenerate(
  options: OntologyGenerateOptions = {},
): Promise<OntologyGenerateOutcome> {
  const done: OntologyGenerateOutcome["files"] = [];
  try {
    const opened = await openOntologyWorkspace(options.root);
    if ("reason" in opened) return couldNotRun(opened.reason);
    const { workspace } = opened;

    const compiler = await import("./compiler.js");
    const emitted = await compiler.emitOntologyFromDisk({
      ontologyPath: workspace.sourcePath,
      knownBoundedContexts: workspace.knownBoundedContexts,
      parse: parseOntologyYaml,
    });
    if (!emitted.success) {
      const { code, message } = emitted.error;
      return couldNotRun(`${workspace.source}: [${code}] ${message}`);
    }

    const plan: PlannedFile[] = [];
    const refused: OntologyGenerateOutcome["refused"] = [];
    for (const { path: relative, content } of emitted.value) {
      const shown = `${workspace.outDir}/${relative}`;
      const target = path.join(workspace.outDirPath, ...relative.split("/"));
      const planned = await planFile(
        workspace,
        target,
        content,
        options.force === true,
        compiler.isGeneratedOntologyFile,
      );
      if ("refusal" in planned) {
        refused.push({ path: shown, reason: planned.refusal });
      } else {
        plan.push({ path: shown, target, content, ...planned });
      }
    }
    if (refused.length > 0) {
      return { exitCode: 1, files: [], refused, reason: null };
    }

    for (const file of plan) {
      if (options.dryRun !== true && file.action !== "unchanged") {
        try {
          await writePlanned(workspace, file);
        } catch (e) {
          return couldNotRun(
            `${file.path} was not written: ${messageOf(e)}`,
            done,
          );
        }
        const misplaced = await checkWritten(workspace, file);
        if (misplaced !== null) {
          return couldNotRun(
            `${file.path} failed the check after it was written: ${misplaced}`,
            done,
          );
        }
      }
      done.push({ path: file.path, action: file.action });
    }
    return { exitCode: 0, files: done, refused: [], reason: null };
  } catch (e) {
    return couldNotRun(messageOf(e), done);
  }
}
