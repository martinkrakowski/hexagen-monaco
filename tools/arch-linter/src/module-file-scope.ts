import path from "node:path";
import type { SourceFile } from "ts-morph";

const toPosix = (filePath: string) => filePath.replace(/\\/g, "/");

/** Whether `target`, as written, is `root` itself or below it. */
export function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/** The entries whose directory is not `rootDir` itself or below it. */
export function moduleRootsOutside<T extends { readonly root: string }>(
  rootDir: string,
  modules: readonly T[],
): T[] {
  return modules.filter(({ root }) => !isInside(rootDir, root));
}

/**
 * Does a ts-morph source-file path live under a module's directory?
 *
 * The two sides speak different path conventions and must be reconciled
 * before they are compared:
 *
 * - ts-morph (`SourceFile.getFilePath()`) returns TypeScript's own form —
 *   **forward slashes on every platform**, including Windows.
 * - A module root comes from `path.join` / `path.resolve` — **native**
 *   separators, so backslashes on Windows.
 *
 * Comparing them directly matched nothing on Windows, so every module scanned
 * zero source files and `hexagen-lint` exited 2 with "NOTHING WAS CHECKED".
 * The shipped linter could not analyse a single file on Windows; the
 * fail-closed vacuity guard is the only reason it said so instead of
 * reporting a clean tree. Same class as #466, recurring at a call site that
 * the earlier fix did not reach — `resolve-scope.ts` and
 * `layer-purity-violation.ts` already normalise, `cli.ts` did not.
 *
 * The trailing-separator boundary is load-bearing: without it `ui` matches
 * `ui-projection-compiler`.
 */
export function isFileUnderModule(
  tsMorphFilePath: string,
  moduleNativePath: string,
): boolean {
  const modulePosix = toPosix(moduleNativePath).replace(/\/+$/, "");
  const filePosix = toPosix(tsMorphFilePath);
  return filePosix === modulePosix || filePosix.startsWith(modulePosix + "/");
}

/**
 * A source file of this project, so a specifier that resolves to it (a
 * `tsconfig` path alias such as `@/lib/x`) names no npm package. A declaration
 * file may only describe a package, so it does not count.
 */
export function isProjectSource(
  file: Pick<SourceFile, "getFilePath" | "isDeclarationFile"> | undefined,
): boolean {
  return (
    file !== undefined &&
    !file.isDeclarationFile() &&
    !toPosix(file.getFilePath()).includes("/node_modules/")
  );
}
