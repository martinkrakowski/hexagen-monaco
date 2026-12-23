import { spawnSync } from "node:child_process";
import { resolveToolLinterBin } from "../../arch-linter-bin.js";
import { resolveLinterTimeoutMs } from "../../linter.js";
import type { DriftSummary, LintCollector } from "./types.js";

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

/** Same ceiling on captured linter stdout as `hexagen scan`. */
const LINT_STDOUT_MAX_BYTES = 32 * 1024 * 1024;

/**
 * Run the `hexagen-lint` installed with this CLI against `workspaceRoot`, as
 * `hexagen scan` does: the package's `.js` entry on the current Node, no shell.
 */
export function createSpawnLintCollector(workspaceRoot: string): LintCollector {
  return {
    collect() {
      const bin = resolveToolLinterBin();
      if (bin === null) {
        return empty(false, "hexagen-lint binary was not found");
      }
      const result = spawnSync(
        process.execPath,
        [bin, "--root", workspaceRoot, "--json", "--ratchet"],
        {
          cwd: workspaceRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          maxBuffer: LINT_STDOUT_MAX_BYTES,
          timeout: resolveLinterTimeoutMs(),
        },
      );
      if (result.error) {
        const code = (result.error as NodeJS.ErrnoException).code;
        return empty(
          false,
          code === "ETIMEDOUT"
            ? "hexagen-lint timed out"
            : code === "ENOBUFS"
              ? `hexagen-lint produced more than ${LINT_STDOUT_MAX_BYTES} bytes of output and was stopped`
              : `hexagen-lint failed to start: ${result.error.message}`,
        );
      }
      if (result.status === null) {
        return empty(false, `hexagen-lint was stopped by ${result.signal}`);
      }
      // A non-zero exit is how the linter reports violations.
      try {
        return parseLintJson(result.stdout);
      } catch (parseError) {
        return empty(
          false,
          `hexagen-lint output was not valid JSON: ${
            (parseError as Error).message
          }`,
        );
      }
    },
  };
}

export function parseLintJson(stdout: string): DriftSummary {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"))
    .at(-1);
  if (!line) return empty(false);
  const raw = JSON.parse(line) as {
    fresh?: unknown;
    baselined?: unknown;
    stale?: unknown;
    expired?: unknown;
  };
  const asEntries = (value: unknown) =>
    Array.isArray(value)
      ? value.flatMap((item) => {
          if (
            typeof item !== "object" ||
            item === null ||
            typeof (item as { rule?: unknown }).rule !== "string" ||
            typeof (item as { file?: unknown }).file !== "string"
          ) {
            return [];
          }
          const rec = item as {
            rule: string;
            file: string;
            specifier?: string;
            message?: string;
            reason?: string;
            expires?: string;
          };
          return [
            {
              rule: rec.rule,
              file: rec.file,
              specifier: rec.specifier ?? "",
              message: rec.message ?? "",
              reason: rec.reason,
              expires: rec.expires,
            },
          ];
        })
      : [];
  return {
    fresh: asEntries(raw.fresh),
    baselined: asEntries(raw.baselined),
    stale: asEntries(raw.stale),
    expired: asEntries(raw.expired),
    collected: true,
  };
}
