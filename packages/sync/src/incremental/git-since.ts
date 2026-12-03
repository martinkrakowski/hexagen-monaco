// git-since.ts – `--since <git-ref>` scoping for `sync --check` (issue #907)
//
// Resolves the set of bounded-context modules whose files changed since a
// git ref, so a drift gate can re-verify only the affected contexts (the
// unchanged ones are guarded by the input-hash cache — see check-cache.ts).
//
// Fail-closed contract (dispatch HXI907 §2.A): ANY anomaly — an unsafe ref,
// a missing git binary, a non-git directory, an unknown ref, a shallow clone
// without the ref's objects, or a parse failure — returns a FULL fallback.
// A ref error must never shrink the work being verified, and therefore must
// never be able to produce a bogus "converged".
//
// No shell, ever: git is spawned via execFile with a fixed argv, and the ref
// is validated against a conservative charset first so it can neither break
// out of its argv position (no leading `-`, no whitespace/control chars) nor
// smuggle a range/flag inside the `<ref>..HEAD` token.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { LoggerPort } from "@hexagen/shared";

const execFileAsync = promisify(execFile);

/** Where a `--since` resolution landed. */
export type SinceScopeResult =
  | {
      kind: "scoped";
      /** Affected bounded-context module names (subset of `moduleNames`). */
      modules: string[];
    }
  | {
      kind: "full";
      /** Human-readable reason the scope fell back to a full check. */
      reason: string;
    };

export interface ResolveSinceScopeOptions {
  /** The raw `--since` value (already a single CLI token). */
  gitRef: string;
  /** Workspace root — passed to git via `-C`, never via a shell cwd string. */
  workspaceRoot: string;
  /** Bounded-context module names from the loaded manifest. */
  moduleNames: readonly string[];
  logger: LoggerPort;
  /**
   * Test seam: the git binary to exec. Defaults to `"git"` resolved from
   * PATH; tests inject a non-existent path to pin the missing-git fallback.
   */
  gitPath?: string;
}

/**
 * Conservative git-ref charset: starts alphanumeric, then alphanumerics plus
 * `._/-`. This rejects flag injection (no leading `-`), shell metacharacters,
 * whitespace and control characters, `..` range/Traversal shapes are rejected
 * separately, and multi-token strings are impossible (no whitespace). Typical
 * refs — `HEAD`, `main`, `origin/main`, `v1.2.3`, a full or short SHA — all
 * pass; anything exotic fails closed to a full check, which is always safe.
 */
const SAFE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export function isSafeGitRef(ref: unknown): ref is string {
  return (
    typeof ref === "string" &&
    ref.length > 0 &&
    ref.length <= 256 &&
    SAFE_REF_PATTERN.test(ref) &&
    !ref.includes("..")
  );
}

/** Root-level config files whose change invalidates the whole scope. */
const GLOBAL_ROOT_FILES: ReadonlySet<string> = new Set([
  "package.json",
  "tsconfig.base.json",
  "turbo.json",
  ".prettierrc.json",
]);

/**
 * Parse `git status --porcelain=v1 -z` output into workspace-relative paths.
 *
 * NUL-separated records; each record is `XY <path>` (two status chars, one
 * space, then the path). Rename/copy records (`R`/`C` in either column) carry
 * the ORIGINAL path as a second NUL-separated token; BOTH paths are kept —
 * the destination (new file) AND the origin (old path). The origin may live
 * in a package that is not a bounded context (e.g. an uncommitted rename out
 * of `packages/unknown/...`), and dropping it would silently skip the full
 * fallback that such a change requires (FIX 4).
 *
 * Throws on a malformed record — the caller fails closed to a full check
 * rather than guess at partial output.
 */
export function parseStatusPorcelainZ(stdout: string): string[] {
  const paths: string[] = [];
  const tokens = stdout.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.length === 0) continue; // trailing NUL / separator artifacts
    if (token.length < 4 || token.slice(2, 3) !== " ") {
      throw new Error(
        `malformed git status record: ${JSON.stringify(
          token.length > 32 ? `${token.slice(0, 32)}…` : token,
        )}`,
      );
    }
    const xy = token.slice(0, 2);
    paths.push(token.slice(3));
    if (xy.includes("R") || xy.includes("C")) {
      // Rename/copy: the NEXT token is the paired original path — consume it
      // as a changed path too (it is not an independent record), so scope
      // mapping sees the origin as well as the destination.
      if (i + 1 >= tokens.length || tokens[i + 1].length === 0) {
        throw new Error("git status rename record without a paired path");
      }
      paths.push(tokens[i + 1]);
      i++;
    }
  }
  return paths;
}

/**
 * Split `git diff --name-only -z` output (NUL-separated paths, no status
 * column). Throws on an empty record that is not the trailing one — the
 * caller fails closed rather than verify a mis-parsed scope.
 */
export function parseDiffNameOnlyZ(stdout: string): string[] {
  const tokens = stdout.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.length === 0) {
      if (i !== tokens.length - 1) {
        throw new Error("git diff produced an empty path record");
      }
      continue;
    }
    paths.push(token);
  }
  return paths;
}

/**
 * Resolve the `--since <git-ref>` scope for a `--check` run.
 *
 * Changed paths = committed diff (`git diff --name-only -z <ref>..HEAD`)
 * UNION uncommitted/untracked paths (`git status --porcelain=v1 -z`), so
 * local work in progress is never invisible to the scope.
 *
 * Mapping rule (fail-closed): every changed path must map into a known
 * bounded-context package. Anything else — `.architecture/**`, root config,
 * `apps/**`, `tools/**`, unknown `packages/<x>` — escalates to a full check,
 * because those inputs can affect generated output in ways a per-module
 * scope cannot bound.
 */
export async function resolveSinceScope(
  options: ResolveSinceScopeOptions,
): Promise<SinceScopeResult> {
  const { gitRef, workspaceRoot, moduleNames, logger } = options;
  const gitBin = options.gitPath ?? "git";
  const full = (reason: string): SinceScopeResult => ({ kind: "full", reason });

  if (!isSafeGitRef(gitRef)) {
    // The negative branch of the isSafeGitRef predicate narrows `gitRef` to
    // never, so echo the RAW value via an untyped alias.
    const raw: unknown = gitRef;
    return full(
      `unsafe or malformed git ref ${JSON.stringify(
        typeof raw === "string" ? raw.slice(0, 64) : raw,
      )}`,
    );
  }

  let diffStdout: string;
  let statusStdout: string;
  try {
    // argv-only (no shell): the validated ref cannot start with `-`, so the
    // `<ref>..HEAD` token can never be parsed as a git flag.
    ({ stdout: diffStdout } = await execFileAsync(
      gitBin,
      ["-C", workspaceRoot, "diff", "--name-only", "-z", `${gitRef}..HEAD`],
      { maxBuffer: 16 * 1024 * 1024 },
    ));
    ({ stdout: statusStdout } = await execFileAsync(
      gitBin,
      ["-C", workspaceRoot, "status", "--porcelain=v1", "-z"],
      { maxBuffer: 16 * 1024 * 1024 },
    ));
  } catch (err) {
    const reason =
      err instanceof Error ? err.message.split("\n")[0] : String(err);
    return full(
      `could not resolve --since ${JSON.stringify(gitRef)} (invalid ref, missing git, non-git directory, or shallow clone without the ref): ${reason}`,
    );
  }

  let changed: string[];
  try {
    changed = [
      ...new Set([
        ...parseDiffNameOnlyZ(diffStdout),
        ...parseStatusPorcelainZ(statusStdout),
      ]),
    ];
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return full(`could not parse git output for --since: ${reason}`);
  }

  const known = new Set(moduleNames);
  const affected = new Set<string>();
  for (const rawPath of changed) {
    // Normalize to POSIX, workspace-relative, and reject anything that is not
    // a plain relative path (defensive: git never emits absolute paths).
    // `git status -z` collapses fully-untracked DIRECTORIES to `dir/` — keep
    // the directory mapping (minus the trailing slash); a bare `packages/`
    // collapse cannot name a module and fails closed to a full check.
    let rel = rawPath.replaceAll("\\", "/").replace(/^\.\//, "");
    if (rel.endsWith("/")) rel = rel.slice(0, -1);
    if (
      rel.length === 0 ||
      rel.startsWith("/") ||
      rel.split("/").some((p) => p === "" || p === "." || p === "..")
    ) {
      return full(`changed path is not a plain workspace-relative path`);
    }
    if (rel === ".architecture" || rel.startsWith(".architecture/")) {
      return full("architecture configuration changed (.architecture/**)");
    }
    if (GLOBAL_ROOT_FILES.has(rel)) {
      return full(`root configuration changed (${rel})`);
    }
    if (rel.startsWith("apps/")) {
      return full("apps changed (apps/**)");
    }
    const pkgMatch = /^packages\/([^/]+)(\/|$)/.exec(rel);
    if (!pkgMatch) {
      return full(`changed path outside bounded contexts: ${rel}`);
    }
    const moduleName = pkgMatch[1];
    if (!known.has(moduleName)) {
      return full(
        `changed path in a package that is not a bounded context: packages/${moduleName}`,
      );
    }
    affected.add(moduleName);
  }

  const modules = [...affected].sort();
  logger.debug(
    `--since ${gitRef}: ${changed.length} changed path(s) affect ${modules.length} bounded context(s)`,
  );
  return { kind: "scoped", modules };
}
