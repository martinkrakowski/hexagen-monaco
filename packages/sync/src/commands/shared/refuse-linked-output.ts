import { constants, promises as fs, type Stats } from "node:fs";
import path from "node:path";

export interface OutputFile {
  path: string;
  contents: string | Uint8Array;
}

interface CheckedPath {
  /** Where the bytes are written. */
  target: string;
  /** The same place as the caller named it, for messages. */
  shown: string;
}

async function lstatIfPresent(target: string): Promise<Stats | undefined> {
  try {
    return await fs.lstat(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

function relativeInside(root: string, target: string): string | undefined {
  const relative = path.relative(root, target);
  const outside =
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative);
  return outside ? undefined : relative;
}

/**
 * The paths to inspect for one output, top down. Inside the workspace: every
 * component below the workspace root. Outside it: the containing directory and
 * the file.
 */
async function pathsToCheck(
  workspaceRoot: string,
  output: string,
): Promise<CheckedPath[]> {
  const root = path.resolve(workspaceRoot);
  const realRoot = await fs.realpath(root);
  const resolved = path.resolve(output);

  for (const base of [root, realRoot]) {
    const relative = relativeInside(base, resolved);
    if (relative === undefined) continue;
    const segments = relative.split(path.sep);
    return segments.map((_, index) => {
      const below = segments.slice(0, index + 1);
      return {
        target: path.join(realRoot, ...below),
        shown: path.join(base, ...below),
      };
    });
  }

  return [path.dirname(resolved), resolved].map((p) => ({
    target: p,
    shown: p,
  }));
}

async function inspect(checked: CheckedPath[]): Promise<void> {
  for (const [index, { target, shown }] of checked.entries()) {
    const stats = await lstatIfPresent(target);
    if (stats === undefined) continue;
    if (stats.isSymbolicLink()) {
      throw new Error(`Refusing to write: ${shown} is a symbolic link.`);
    }
    if (index === checked.length - 1 && !stats.isFile()) {
      throw new Error(`Refusing to write: ${shown} is not a regular file.`);
    }
  }
}

async function writeOne(
  target: string,
  contents: string | Uint8Array,
): Promise<void> {
  const present = (await lstatIfPresent(target)) !== undefined;
  const create = present ? 0 : constants.O_CREAT | constants.O_EXCL;
  // O_NOFOLLOW is undefined on Windows; the lstat check covers that platform.
  const handle = await fs.open(
    target,
    constants.O_WRONLY | create | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    // Truncate by descriptor: Windows rejects O_TRUNC without O_CREAT.
    if (present) await handle.truncate(0);
    await handle.writeFile(contents);
  } finally {
    await handle.close();
  }
}

/**
 * Write command outputs without going through a symbolic link. Every output is
 * checked before the first directory is created or byte is written.
 */
export async function writeOutputFiles(
  workspaceRoot: string,
  outputs: readonly OutputFile[],
): Promise<void> {
  const planned: { target: string; contents: string | Uint8Array }[] = [];
  for (const output of outputs) {
    const checked = await pathsToCheck(workspaceRoot, output.path);
    await inspect(checked);
    planned.push({
      target: checked[checked.length - 1]!.target,
      contents: output.contents,
    });
  }
  for (const { target, contents } of planned) {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await writeOne(target, contents);
  }
}
