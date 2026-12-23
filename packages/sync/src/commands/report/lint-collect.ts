import {
  execFileSync,
  type ExecFileSyncOptionsWithStringEncoding,
} from "node:child_process";
import path from "node:path";
import {
  archLinterCommand,
  resolveArchLinterBin,
} from "../../arch-linter-bin.js";
import type {
  DriftSummary,
  LintCollector,
  ReportBaselineEntry,
  ReportViolation,
} from "./types.js";

function empty(collected: boolean, failureReason?: string): DriftSummary {
  return {
    fresh: [],
    baselined: [],
    stale: [],
    expired: [],
    collected,
    failureReason,
  };
}

/**
 * Ceiling on each captured linter stream (stdout, and stderr where it is
 * piped). Node kills the child and reports ENOBUFS past it, which both callers
 * treat as "could not run": a truncated findings payload must never be dressed
 * up as a verdict. Node's own default is 1 MiB, which the violation text of a
 * large first import can exceed.
 */
export const LINT_OUTPUT_MAX_BYTES = 32 * 1024 * 1024;

const LINT_TIMEOUT_MS = 120_000;

/**
 * Run the installed linter once and return its `--json --ratchet` output.
 *
 * No shell outside Windows: the file is executed directly, so a path with a
 * space needs no quoting. A `.cmd` shim cannot be executed without a shell,
 * so Windows runs the quoted command line of {@link archLinterCommand} and
 * lets the linter find the project from `cwd`.
 */
function runLinter(bin: string, root: string, timeoutMs: number): string {
  const options: ExecFileSyncOptionsWithStringEncoding = {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    maxBuffer: LINT_OUTPUT_MAX_BYTES,
  };
  const args = ["--json", "--ratchet"];
  if (process.platform === "win32") {
    return execFileSync(archLinterCommand(bin), args, {
      ...options,
      shell: true,
    });
  }
  const rooted = ["--root", root, ...args];
  return /\.[cm]?js$/i.test(bin)
    ? execFileSync(process.execPath, [bin, ...rooted], options)
    : execFileSync(bin, rooted, options);
}

/** Longest part of the linter's own message that a report repeats. */
const LINT_MESSAGE_MAX_CHARS = 2000;

/**
 * Why a run printed no JSON result. The linter says so on stderr ("FATAL
 * ERROR: ..."), so that text is the reason: on one line, because the report
 * puts it inside a sentence, and only its end when it is long.
 */
function noResultReason(status: number, stderr: string): string {
  const outcome = `hexagen-lint exited with code ${status} and printed no JSON result`;
  const text = stderr.replace(/\s+/g, " ").trim();
  if (text === "") {
    return `${outcome}; run hexagen-lint to see its message`;
  }
  return text.length > LINT_MESSAGE_MAX_CHARS
    ? `${outcome}: …${text.slice(-LINT_MESSAGE_MAX_CHARS)}`
    : `${outcome}: ${text}`;
}

/** Parse the linter's stdout; an unreadable result always carries a reason. */
function readLintOutput(
  stdout: string,
  status: number,
  stderr = "",
): DriftSummary {
  try {
    const parsed = parseLintJson(stdout);
    return parsed.collected || parsed.failureReason !== undefined
      ? parsed
      : empty(false, noResultReason(status, stderr));
  } catch (parseError) {
    return empty(
      false,
      `hexagen-lint output was not valid JSON: ${
        (parseError as Error).message
      }`,
    );
  }
}

export function createSpawnLintCollector(
  workspaceRoot: string,
  /** Test seam; the command always uses the default. */
  timeoutMs: number = LINT_TIMEOUT_MS,
): LintCollector {
  return {
    collect() {
      const root = path.resolve(workspaceRoot);
      const bin = resolveArchLinterBin(root);
      if (bin === null) {
        return empty(false, "hexagen-lint binary was not found");
      }
      try {
        return readLintOutput(runLinter(bin, root, timeoutMs), 0);
      } catch (error) {
        const err = error as {
          stdout?: string;
          stderr?: string;
          status?: number | null;
          signal?: string | null;
          message?: string;
          code?: string;
        };
        // Before stdout is looked at: a run that was stopped has no verdict,
        // even when a complete JSON line was already captured.
        if (err.code === "ETIMEDOUT") {
          return empty(false, "hexagen-lint timed out");
        }
        if (err.code === "ENOBUFS") {
          return empty(
            false,
            `hexagen-lint produced more than ${LINT_OUTPUT_MAX_BYTES} bytes of output and was stopped`,
          );
        }
        // A non-zero exit is how the linter reports violations.
        if (typeof err.status === "number") {
          return readLintOutput(err.stdout ?? "", err.status, err.stderr ?? "");
        }
        // Not err.message here: for a process that ran, it repeats all of stderr.
        if (err.signal) {
          return empty(false, `hexagen-lint was stopped by ${err.signal}`);
        }
        return empty(false, err.message ?? "hexagen-lint failed to start");
      }
    },
  };
}

const isText = (value: unknown): value is string => typeof value === "string";
const isOptionalText = (value: unknown): value is string | undefined =>
  value === undefined || isText(value);

/** The entries of one list, or null when it is no list or holds anything else. */
function readEntries(
  value: unknown,
): (ReportViolation & ReportBaselineEntry)[] | null {
  if (!Array.isArray(value)) return null;
  const entries: (ReportViolation & ReportBaselineEntry)[] = [];
  for (const item of value as unknown[]) {
    const { rule, file, specifier, message, reason, expires } = (item ??
      {}) as Record<string, unknown>;
    if (
      !isText(rule) ||
      !isText(file) ||
      !isOptionalText(specifier) ||
      !isOptionalText(message) ||
      !isOptionalText(reason) ||
      !isOptionalText(expires)
    ) {
      return null;
    }
    entries.push({
      rule,
      file,
      specifier: specifier ?? "",
      message: message ?? "",
      reason,
      expires,
    });
  }
  return entries;
}

/**
 * Read the last JSON line of `hexagen-lint --json`. Unknown keys are ignored.
 * Every linter with `--json` prints all four lists, so a missing list or an
 * unreadable entry means the result was not understood: it is refused as a
 * whole, because leaving it out would read as "nothing found".
 */
export function parseLintJson(stdout: string): DriftSummary {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"))
    .at(-1);
  if (!line) return empty(false);
  const raw = JSON.parse(line) as Record<string, unknown>;
  const fresh = readEntries(raw.fresh);
  const baselined = readEntries(raw.baselined);
  const stale = readEntries(raw.stale);
  const expired = readEntries(raw.expired);
  if (!fresh || !baselined || !stale || !expired) {
    return empty(
      false,
      "hexagen-lint printed a JSON result without readable fresh, baselined, stale and expired lists",
    );
  }
  return { fresh, baselined, stale, expired, collected: true };
}
