import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ensureExcluded,
  GitExcludeError,
} from "../commands/shared/git-exclude.js";
import { ok, err, type Result } from "../domain/result.js";
import type { FileChange } from "./change-recorder.js";

const STATE_DIR = [".hexagen", "refactor"];
const MAX_LISTED = 20;

function git(
  cwd: string,
  args: string[],
  extra: { input?: string; indexFile?: string } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      {
        cwd,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: "0",
          ...(extra.indexFile ? { GIT_INDEX_FILE: extra.indexFile } : {}),
        },
      },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        reject(
          new Error(
            `git ${args.find((arg) => !arg.startsWith("--"))} failed: ${(stderr || stdout || error.message).trim()}`,
          ),
        );
      },
    );
    if (extra.input !== undefined) {
      // A git that exits early reports through the callback; the pipe error
      // itself carries nothing more.
      child.stdin?.on("error", () => {});
      child.stdin?.end(extra.input);
    }
  });
}

async function topLevel(workspaceRoot: string): Promise<string> {
  const printed = await git(workspaceRoot, ["rev-parse", "--show-toplevel"]);
  return fs.realpath(printed.replace(/\n$/, ""));
}

/** Path relative to the repository root, or `null` when it lies outside. */
async function repoPath(top: string, filePath: string): Promise<string | null> {
  const parent = await fs
    .realpath(path.dirname(filePath))
    .catch(() => path.dirname(filePath));
  const relative = path.relative(
    top,
    path.join(parent, path.basename(filePath)),
  );
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join("/");
}

/** Every uncommitted entry of the repository, untracked files included. */
async function uncommittedPaths(workspaceRoot: string): Promise<string[]> {
  const out = await git(workspaceRoot, [
    "status",
    "--porcelain",
    "-z",
    "--no-renames",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  return out
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(3));
}

function listPaths(paths: string[]): string {
  const shown = paths.slice(0, MAX_LISTED).map((p) => `  ${p}`);
  if (paths.length > MAX_LISTED) {
    shown.push(`  ... and ${paths.length - MAX_LISTED} more`);
  }
  return shown.join("\n");
}

async function requireCleanTree(
  workspaceRoot: string,
): Promise<Result<void, Error>> {
  let dirty: string[];
  try {
    dirty = await uncommittedPaths(workspaceRoot);
  } catch (error) {
    return err(
      new Error(
        `Refactoring needs a git repository to check for uncommitted changes. ${(error as Error).message}`,
      ),
    );
  }
  if (dirty.length === 0) return ok(undefined);
  return err(
    new Error(
      `Refusing to refactor: there are uncommitted changes (untracked files count). Commit or stash them first.\n${listPaths(dirty)}`,
    ),
  );
}

/**
 * Create the ignored folder the diffs go to, before anything is changed.
 * The entry goes into the repository's exclude file, not its `.gitignore`.
 */
async function prepareDiffDir(
  workspaceRoot: string,
): Promise<Result<string, Error>> {
  try {
    const top = await topLevel(workspaceRoot);
    let dir = await fs.realpath(workspaceRoot);
    for (const segment of STATE_DIR) {
      dir = path.join(dir, segment);
      const stat = await fs.lstat(dir).catch(() => null);
      if (stat && !stat.isDirectory()) {
        throw new Error(`${dir} is not a plain directory`);
      }
      if (!stat) await fs.mkdir(dir);
    }
    const relative = path.relative(top, dir).split(path.sep).join("/");
    await ensureExcluded(top, `${relative}/`);
    // Fails (exit 1) when a rule in the repository re-includes the folder.
    await git(top, ["check-ignore", "-q", "--", `${relative}/probe.diff`]);
    return ok(dir);
  } catch (error) {
    const reason =
      error instanceof GitExcludeError || error instanceof Error
        ? error.message
        : String(error);
    return err(
      new Error(
        `Cannot prepare the ignored folder ${STATE_DIR.join("/")} for the diff: ${reason}`,
      ),
    );
  }
}

/** A tree holding exactly the given contents, built in a throwaway index. */
async function writeTree(
  top: string,
  indexFile: string,
  contents: ReadonlyArray<readonly [string, string | null]>,
): Promise<string> {
  for (const [relative, content] of contents) {
    if (content === null) continue;
    const blob = await git(
      top,
      ["hash-object", "-w", "--no-filters", "--stdin"],
      { input: content },
    );
    await git(
      top,
      ["update-index", "--add", "--cacheinfo", "100644", blob.trim(), relative],
      { indexFile },
    );
  }
  return (await git(top, ["write-tree"], { indexFile })).trim();
}

/** Write the diff of the given files only (before versus now). */
async function saveDiff(
  workspaceRoot: string,
  diffDir: string,
  label: "applied" | "rolled-back",
  files: readonly FileChange[],
): Promise<string> {
  const top = await topLevel(workspaceRoot);
  const before: Array<[string, string | null]> = [];
  const after: Array<[string, string | null]> = [];
  for (const file of files) {
    const relative = await repoPath(top, file.path);
    if (relative === null) continue;
    before.push([relative, file.before]);
    after.push([
      relative,
      await fs.readFile(file.path, "utf8").catch(() => null),
    ]);
  }

  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-diff-"));
  try {
    const from = await writeTree(top, path.join(scratch, "before"), before);
    const to = await writeTree(top, path.join(scratch, "after"), after);
    const diff = await git(top, [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "-M",
      from,
      to,
    ]);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const target = path.join(diffDir, `${stamp}-${process.pid}-${label}.diff`);
    await fs.writeFile(target, diff, { flag: "wx", mode: 0o600 });
    return target;
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

/** Stage and commit the given files and nothing else. */
async function commitFiles(
  workspaceRoot: string,
  files: readonly FileChange[],
  message: string,
): Promise<Result<void, Error>> {
  try {
    const top = await topLevel(workspaceRoot);
    const paths: string[] = [];
    for (const file of files) {
      const relative = await repoPath(top, file.path);
      if (relative !== null) paths.push(relative);
    }
    // Literal, so a folder such as `[id]` names itself and nothing else.
    const literal = "--literal-pathspecs";
    await git(top, [literal, "add", "-A", "--", ...paths]);
    await git(top, [literal, "commit", "-m", message, "--", ...paths]);
    return ok(undefined);
  } catch (error) {
    return err(error as Error);
  }
}

export {
  requireCleanTree,
  prepareDiffDir,
  saveDiff,
  commitFiles,
  uncommittedPaths,
  listPaths,
};
