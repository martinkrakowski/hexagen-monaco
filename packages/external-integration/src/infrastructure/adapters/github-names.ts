/**
 * The one definition of the repository names, branch names and file paths that
 * may be sent to GitHub. Each of them ends up inside an API path or a tree
 * entry, so every write path checks them here before its first request.
 */

/** Account login: alphanumerics, hyphens, and `_` for managed accounts. */
const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
/** Characters `git check-ref-format` refuses, plus control characters. */
// eslint-disable-next-line no-control-regex
const REF_FORBIDDEN = /[\u0000-\u0020\u007f~^:?*[\\]|\.\.|@\{|\/\//;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_REF_LENGTH = 255;
const MAX_PATH_LENGTH = 4096;

export function isValidOwner(value: unknown): value is string {
  return typeof value === "string" && OWNER_PATTERN.test(value);
}

export function isValidRepoName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    REPO_PATTERN.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

export function isValidBranchName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_REF_LENGTH &&
    !REF_FORBIDDEN.test(value) &&
    !value.startsWith("-") &&
    !value.endsWith(".") &&
    value
      .split("/")
      .every((s) => s !== "" && !s.startsWith(".") && !s.endsWith(".lock"))
  );
}

/** A repository-relative file path: no root, no `.`/`..`, nothing in `.git`. */
export function isValidFilePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_PATH_LENGTH &&
    !CONTROL_CHARS.test(value) &&
    value
      .split("/")
      .every(
        (s) =>
          s !== "" && s !== "." && s !== ".." && s.toLowerCase() !== ".git",
      )
  );
}

/** URL path for a branch name; `/` stays a separator. */
export function branchUrlPath(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

/** Returns why the target cannot be used, or `null` when it can. */
export function describeInvalidTarget(target: {
  owner: unknown;
  repo: unknown;
  branch?: unknown;
  paths?: readonly unknown[];
}): string | null {
  if (!isValidOwner(target.owner)) return "Invalid repository owner";
  if (!isValidRepoName(target.repo)) {
    return (
      "Invalid repository name: use letters, numbers, '.', '-' and '_' " +
      "(100 characters at most)"
    );
  }
  if (target.branch !== undefined && !isValidBranchName(target.branch)) {
    return "Invalid branch name";
  }
  if (target.paths && !target.paths.every(isValidFilePath)) {
    return "Invalid file path";
  }
  return null;
}
