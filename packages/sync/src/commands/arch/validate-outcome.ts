export const ARCH_VALIDATE_JSON_SCHEMA_VERSION = 1;

export type ArchValidateStatus = "compliant" | "violations" | "could-not-run";

export interface LintCounts {
  fresh: number;
  expired: number;
  baselineGrowth: number;
  filesScanned: number | null;
}

export interface ArchValidateOutcome {
  status: ArchValidateStatus;
  exitCode: 0 | 1 | 2;
  counts: LintCounts | null;
  reason: string | null;
  /**
   * The linter's `assumptions` object, passed through as printed. null when the
   * check did not run or the installed linter predates the key.
   */
  assumptions?: Record<string, unknown> | null;
  /** The linter's `rulesLoosened` object, passed through on the same terms. */
  rulesLoosened?: Record<string, unknown> | null;
}

/**
 * A base ref is passed to the linter as one argument; only the characters of
 * an ordinary branch, tag or hash are accepted, and no leading dash (so it
 * cannot read as an option).
 */
export function isPlainGitRef(ref: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(ref);
}

/** Last stdout line that starts with "{", parsed. null when absent, unparseable or not an object. */
function lastJsonObject(stdout: string): Record<string, unknown> | null {
  let lastObjectLine: string | null = null;
  for (const line of stdout.split("\n")) {
    if (line.trimStart().startsWith("{")) {
      lastObjectLine = line;
    }
  }
  if (lastObjectLine === null) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(lastObjectLine);
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

/** The counts of the linter's JSON line. null when there is no line, or it misses any of the three arrays. */
export function parseLintJsonLine(stdout: string): LintCounts | null {
  const obj = lastJsonObject(stdout);
  if (
    obj === null ||
    !Array.isArray(obj.fresh) ||
    !Array.isArray(obj.expired) ||
    !Array.isArray(obj.baselineGrowth)
  ) {
    return null;
  }

  const filesScanned = obj.filesScanned;
  if (filesScanned !== null) {
    if (
      typeof filesScanned !== "number" ||
      !Number.isInteger(filesScanned) ||
      filesScanned <= 0
    ) {
      return null;
    }
  }

  return {
    fresh: obj.fresh.length,
    expired: obj.expired.length,
    baselineGrowth: obj.baselineGrowth.length,
    filesScanned: filesScanned as number | null,
  };
}

function objectAt(stdout: string, key: string): Record<string, unknown> | null {
  const value = lastJsonObject(stdout)?.[key];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The linter's `assumptions` object, or null when its JSON line has none. */
export function parseLintAssumptions(
  stdout: string,
): Record<string, unknown> | null {
  return objectAt(stdout, "assumptions");
}

/** One line per rule the change loosened against the base it was compared with. */
export function rulesLoosenedLines(outcome: ArchValidateOutcome): string[] {
  const entries = outcome.rulesLoosened?.entries;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry: unknown) => {
    const { kind, subject, change, source } = (entry ?? {}) as Record<
      string,
      unknown
    >;
    return typeof subject === "string" && typeof change === "string"
      ? [`[${String(kind)}] ${subject}: ${change} (${String(source)})`]
      : [];
  });
}

/** Why the rules were not compared with the base, or null when they were. */
export function rulesNotComparedReason(
  outcome: ArchValidateOutcome,
): string | null {
  const { compared, reason } = outcome.rulesLoosened ?? {};
  return compared === false && typeof reason === "string" ? reason : null;
}

/** The one-line summary the linter puts in `assumptions.summary`. */
export function assumptionsSummary(
  outcome: ArchValidateOutcome,
): string | null {
  const summary = outcome.assumptions?.summary;
  return typeof summary === "string" && summary !== "" ? summary : null;
}

/** One line per declared module whose root directory the linter did not find. */
export function missingRootLines(outcome: ArchValidateOutcome): string[] {
  const missing = outcome.assumptions?.moduleRootsMissing;
  if (!Array.isArray(missing)) return [];
  return missing.flatMap((entry: unknown) => {
    const { module, root } = (entry ?? {}) as {
      module?: unknown;
      root?: unknown;
    };
    return typeof module === "string" && typeof root === "string"
      ? [
          `Module '${module}' was not evaluated: root directory not found at ${root}`,
        ]
      : [];
  });
}

/**
 * Whether the linter compared anything with a base ref. `baselineGrowth: 0`
 * means "none" only when this is true; null means the linter did not say.
 */
function baseCompared(outcome: ArchValidateOutcome): boolean | null {
  const baseRef = outcome.assumptions?.baseRef;
  if (typeof baseRef !== "object" || baseRef === null) return null;
  const compared = (baseRef as { compared?: unknown }).compared;
  return typeof compared === "boolean" ? compared : null;
}

/**
 * linterExit: the child's numeric exit code, or null when it did not exit on its own
 * (timeout or signal). json: whether `--json` was passed to the linter.
 */
export function classifyLintRun(
  linterExit: number | null,
  stdout: string,
  json: boolean,
): ArchValidateOutcome {
  if (linterExit === null) {
    return {
      status: "could-not-run",
      exitCode: 2,
      counts: null,
      reason: "hexagen-lint did not exit on its own (timeout or signal)",
    };
  }

  if (linterExit === 0) {
    if (json) {
      const counts = parseLintJsonLine(stdout);
      if (counts === null) {
        return {
          status: "could-not-run",
          exitCode: 2,
          counts: null,
          reason: "hexagen-lint exited 0 but printed no readable JSON line",
        };
      }
      return {
        status: "compliant",
        exitCode: 0,
        counts,
        reason: null,
        assumptions: parseLintAssumptions(stdout),
        rulesLoosened: objectAt(stdout, "rulesLoosened"),
      };
    }
    return { status: "compliant", exitCode: 0, counts: null, reason: null };
  }

  if (linterExit === 1) {
    if (!json) {
      return { status: "violations", exitCode: 1, counts: null, reason: null };
    }
    const counts = parseLintJsonLine(stdout);
    if (counts === null) {
      // A crashed linter exits 1 with a stack trace and no JSON line. Nothing
      // was checked, so "could not run" (exit 2) — never "violations".
      return {
        status: "could-not-run",
        exitCode: 2,
        counts: null,
        reason: "hexagen-lint exited 1 but printed no readable JSON line",
      };
    }
    return {
      status: "violations",
      exitCode: 1,
      counts,
      reason: null,
      assumptions: parseLintAssumptions(stdout),
      rulesLoosened: objectAt(stdout, "rulesLoosened"),
    };
  }

  return {
    status: "could-not-run",
    exitCode: 2,
    counts: null,
    reason: "hexagen-lint exited " + String(linterExit),
  };
}

/** `--base-ref` was given a value that is not a plain ref name. */
export function badBaseRefOutcome(ref: string): ArchValidateOutcome {
  return {
    status: "could-not-run",
    exitCode: 2,
    counts: null,
    reason: "--base-ref is not a branch, tag or commit hash: " + ref,
  };
}

/** The installed linter ignored `--base-ref`, so there is no comparison to report. */
export function baseNotComparedOutcome(ref: string): ArchValidateOutcome {
  return {
    status: "could-not-run",
    exitCode: 2,
    counts: null,
    reason:
      "the installed hexagen-lint did not compare the rules with " +
      ref +
      " — update @hexagen-monaco/arch-linter",
  };
}

export function linterNotFoundOutcome(): ArchValidateOutcome {
  return {
    status: "could-not-run",
    exitCode: 2,
    counts: null,
    reason: "arch-linter not found — install @hexagen-monaco/arch-linter",
  };
}

/**
 * No `.architecture/manifest.yaml` is reachable from `cwd`. getProjectRoot()
 * would process.exit(1) here, with no JSON line in --json mode; the consumer
 * contract needs could-not-run/2 through the normal emission paths.
 */
export function noManifestOutcome(cwd: string): ArchValidateOutcome {
  return {
    status: "could-not-run",
    exitCode: 2,
    counts: null,
    reason: "no .architecture/manifest.yaml found from " + cwd,
  };
}

export function toArchValidateJson(outcome: ArchValidateOutcome): string {
  return JSON.stringify({
    schemaVersion: ARCH_VALIDATE_JSON_SCHEMA_VERSION,
    command: "arch validate",
    status: outcome.status,
    exitCode: outcome.exitCode,
    fresh: outcome.counts?.fresh ?? null,
    expired: outcome.counts?.expired ?? null,
    baselineGrowth: outcome.counts?.baselineGrowth ?? null,
    filesScanned: outcome.counts?.filesScanned ?? null,
    reason: outcome.reason,
    baseCompared: baseCompared(outcome),
    assumptions: outcome.assumptions ?? null,
    rulesLoosened: outcome.rulesLoosened ?? null,
  });
}
