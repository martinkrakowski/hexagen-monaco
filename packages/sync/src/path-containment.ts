// path-containment.ts – the one check that a path belongs to a directory
import fs from "node:fs/promises";
import path from "node:path";

/** True when `target`, as written, is `root` or below it. */
export function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function codeOf(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/** Real path of `target`, or of its nearest parent that exists. */
async function realExisting(target: string): Promise<string> {
  let current = target;
  for (;;) {
    try {
      return await fs.realpath(current);
    } catch (err) {
      if (codeOf(err) !== "ENOENT") throw err;
      // A link whose target is missing exists, but has no real path.
      const entry = await fs.lstat(current).catch(() => null);
      if (entry?.isSymbolicLink()) {
        throw new Error(`Link has no target: ${current}`);
      }
      const parent = path.dirname(current);
      if (parent === current) throw err;
      current = parent;
    }
  }
}

/**
 * Throw unless `target` is inside `root`, both as written and with links
 * resolved. Neither has to exist yet.
 */
export async function assertInside(
  root: string,
  target: string,
): Promise<void> {
  const from = path.resolve(root);
  const to = path.resolve(target);
  const problem = `Path is not inside ${from}: ${path.relative(from, to)}`;
  if (!isInside(from, to)) throw new Error(problem);

  let realRoot: string;
  try {
    realRoot = await fs.realpath(from);
  } catch (err) {
    // No root yet, so nothing below it can be a link.
    if (codeOf(err) === "ENOENT") return;
    throw err;
  }
  const real = await realExisting(to);
  if (!isInside(realRoot, real)) {
    throw new Error(`${problem} (links to ${real})`);
  }
}

/** Create `dir` and its parents, after checking that it is inside `root`. */
export async function mkdirInside(root: string, dir: string): Promise<void> {
  await assertInside(root, dir);
  await fs.mkdir(dir, { recursive: true });
}
