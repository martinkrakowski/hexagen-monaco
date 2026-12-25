import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BIN_NAME =
  process.platform === "win32" ? "hexagen-lint.cmd" : "hexagen-lint";

/**
 * Package names the linter ships under, newest first: `@hexagen-monaco/*` is
 * the published package a generated project installs; `@hexagen/*` is the
 * workspace name inside this monorepo.
 */
const PACKAGE_NAMES = [
  "@hexagen-monaco/arch-linter",
  "@hexagen/arch-linter",
] as const;

/** Reads `bin["hexagen-lint"]` (or a bare string `bin`) out of a package.json. */
function binEntryOf(pkgJsonPath: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const bin = (parsed as { bin?: unknown }).bin;
  if (typeof bin === "string") return bin;
  if (typeof bin === "object" && bin !== null) {
    const entry = (bin as Record<string, unknown>)["hexagen-lint"];
    if (typeof entry === "string") return entry;
  }
  return null;
}

/**
 * Fallback resolution: find the arch-linter **package** under `<dir>/node_modules`
 * and return the file its `bin` field points at.
 *
 * Needed because Yarn creates a `node_modules/.bin/` entry only for a bin whose
 * target file exists **at install time** — when it does not, no entry is written
 * at all (not even a dangling link). The linter's bin target is a build artifact
 * absent from a fresh checkout, and CI installs exactly once, *before* the first
 * build, so the shim was never created and the strict architecture gate could
 * only ever report "arch-linter not installed" (AUD-010). Whether some workspace
 * declares the linter as a dependency makes no difference; only the target's
 * existence at install time does.
 *
 * Resolution is by bin **name**, read from the package's own `bin` field, so it
 * follows the target wherever that package points it — no path is assumed here.
 * Still existence-checked: an unbuilt linter must resolve to `null` ("could not
 * verify"), never to a path that fails obscurely at exec.
 */
function resolveFromPackage(dir: string): string | null {
  for (const pkgName of PACKAGE_NAMES) {
    const pkgDir = path.join(dir, "node_modules", ...pkgName.split("/"));
    const entry = binEntryOf(path.join(pkgDir, "package.json"));
    if (entry === null) continue;
    const binPath = path.join(pkgDir, entry);
    if (fs.existsSync(binPath)) return binPath;
  }
  return null;
}

/**
 * Resolve the installed `hexagen-lint` bin by walking up from `startDir`,
 * preferring the `node_modules/.bin/` shim and falling back to the arch-linter
 * package's own `bin` target at the same level.
 *
 * The shim name is scope-agnostic, so it resolves both in this monorepo
 * (`@hexagen/arch-linter`) and in a generated project (the
 * `@hexagen-monaco/arch-linter` devDependency). Walking up matters because the
 * project root — where `.architecture/manifest.yaml` lives — isn't guaranteed to
 * be the directory where dependencies were installed (e.g. a nested package
 * whose `node_modules` is hoisted to a parent). Platform-aware: `.cmd` shim on
 * Windows, extensionless symlink on posix.
 *
 * Returns an absolute path, or **`null`** if no installed bin is found while
 * walking up. Callers must handle `null` explicitly — starting a
 * non-existent path yields a generic "command not found" (exit 127), which is
 * indistinguishable from a real lint failure, so the missing-bin case is
 * reported separately ("arch-linter not installed", not "architecture invalid").
 *
 * The returned path may be an executable shim OR a plain `.js` entrypoint. To
 * start it, use {@link resolveArchLinterExec}, which yields a file and an
 * argument list for `execFile`.
 */
// Kept for apps/web (project-scan workspace-root test) and the exec resolver's
// "installed" semantics.
export function resolveArchLinterBin(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, "node_modules", ".bin", BIN_NAME);
    if (fs.existsSync(candidate)) return candidate;
    const fromPackage = resolveFromPackage(dir);
    if (fromPackage !== null) return fromPackage;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The linter installed with this tool: the arch-linter package found by walking
 * up from the tool's own files, the way Node resolves a dependency. Returns its
 * `.js` entry, to be run with `process.execPath` and no shell, or `null`.
 */
export function resolveToolLinterBin(
  fromDir: string = path.dirname(fileURLToPath(import.meta.url)),
): string | null {
  let dir = path.resolve(fromDir);
  for (;;) {
    const bin = resolveFromPackage(dir);
    if (bin !== null) return bin;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The `execFile` start of the linter installed with this tool, checking
 * `workspaceRoot`: the current Node, the linter's `.js` entry, `--root` with
 * the absolute root, and `extraArgs`. `null` when no such linter is installed.
 */
export function toolLinterCommand(
  workspaceRoot: string,
  extraArgs: readonly string[] = [],
  fromDir?: string,
): { file: string; args: string[] } | null {
  const bin = resolveToolLinterBin(fromDir);
  if (bin === null) return null;
  return {
    file: process.execPath,
    args: [bin, "--root", path.resolve(workspaceRoot), ...extraArgs],
  };
}

/**
 * The file and argument list that start a resolved arch-linter bin, for
 * `execFile` (no shell, so no quoting is needed or done).
 *
 * A raw `.js`/`.mjs`/`.cjs` entry runs through `execPath` (the current Node),
 * which behaves the same on every platform. Anything else is a `node_modules/.bin/`
 * shim: a posix symlink with a shebang starts directly, but a Windows `.cmd`
 * batch file cannot start without a shell, so it yields `null`.
 */
export function archLinterExecFromBin(
  bin: string,
  extraArgs: readonly string[] = [],
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[] } | null {
  if (/\.[cm]?js$/i.test(bin)) {
    return { file: execPath, args: [bin, ...extraArgs] };
  }
  if (platform === "win32") return null;
  return { file: bin, args: [...extraArgs] };
}

/**
 * Resolve the installed `hexagen-lint` to a `{ file, args }` pair for
 * `execFile`, walking up from `startDir` like {@link resolveArchLinterBin}.
 * At each level the package's own `.js` entry is preferred over a `.bin` shim,
 * because a Windows `.cmd` shim cannot start without a shell. `extraArgs` are
 * appended, each as one argument. Returns `null` when no startable linter is
 * installed.
 */
export function resolveArchLinterExec(
  startDir: string,
  extraArgs: readonly string[] = [],
): { file: string; args: string[] } | null {
  let dir = path.resolve(startDir);
  for (;;) {
    const fromPackage = resolveFromPackage(dir);
    if (fromPackage !== null) {
      return archLinterExecFromBin(fromPackage, extraArgs);
    }
    const candidate = path.join(dir, "node_modules", ".bin", BIN_NAME);
    if (fs.existsSync(candidate)) {
      const found = archLinterExecFromBin(candidate, extraArgs);
      if (found !== null) return found;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
