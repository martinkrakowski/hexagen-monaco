import type { ProtectedRootFile } from "../../results.js";

/**
 * The message `hexagen sync --check` prints when protected root files differ
 * from the generated output. With `--check-root` it is the failure and says how
 * to resolve it; without, it is a note that the verdict did not count them.
 */
export function describeProtectedRoot(
  files: readonly ProtectedRootFile[],
  checkRoot: boolean,
): string {
  const list = files
    .map((f) => (f.action === "create" ? `${f.path} (missing)` : f.path))
    .join(", ");
  if (!checkRoot) {
    return (
      `Note: ${files.length} protected root file(s) differ from the generated content and are not counted as drift: ${list}. ` +
      "Add --check-root to fail on them."
    );
  }
  return (
    `Protected root drift: ${files.length} file(s) differ from the generated content: ${list}. ` +
    "A plain `hexagen sync` leaves them alone. To restore one, run `hexagen sync --force-root --only <path> --trust`; " +
    "to keep a deliberate change, put the file's content in the manifest under `monorepo.rootFiles` or `monorepo.archInvariants`."
  );
}
