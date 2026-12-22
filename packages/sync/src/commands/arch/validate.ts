import { exec } from "node:child_process";
import { promisify } from "node:util";
import {
  archLinterCommand,
  resolveArchLinterBin,
} from "../../arch-linter-bin.js";
import {
  DEFAULT_ARCH_VALIDATE_TIMEOUT_MS,
  resolveLinterTimeoutMs,
} from "../../linter.js";
import { findProjectRoot } from "../shared/project-root.js";
import {
  assumptionsSummary,
  badBaseRefOutcome,
  baseNotComparedOutcome,
  classifyLintRun,
  isPlainGitRef,
  linterNotFoundOutcome,
  missingRootLines,
  noManifestOutcome,
  rulesLoosenedLines,
  rulesNotComparedReason,
  toArchValidateJson,
  type ArchValidateOutcome,
} from "./validate-outcome.js";

const execAsync = promisify(exec);

export async function validateCommand(
  options: { json?: boolean; baseRef?: string } = {},
): Promise<void> {
  const json = options.json === true;
  const { baseRef } = options;
  const workspaceRoot = findProjectRoot(process.cwd());

  let outcome: ArchValidateOutcome;
  let stderr = "";

  if (workspaceRoot === null) {
    outcome = noManifestOutcome(process.cwd());
  } else if (baseRef !== undefined && !isPlainGitRef(baseRef)) {
    outcome = badBaseRefOutcome(baseRef);
  } else {
    if (!json) {
      console.log("Running architecture validation...\n");
    }

    const bin = resolveArchLinterBin(workspaceRoot);

    if (bin === null) {
      outcome = linterNotFoundOutcome();
    } else {
      let linterExit: number | null;
      let stdout = "";
      try {
        // Always --json, in human mode too: an exit 1 with no readable line
        // (a crashed linter) is detectable in both modes. Only the
        // classification reads the JSON line; the rendering reads stderr.
        const base =
          baseRef === undefined ? "" : ` --pr-diff --base-ref ${baseRef}`;
        const result = await execAsync(
          `${archLinterCommand(bin)} --json${base}`,
          {
            cwd: workspaceRoot,
            // ARCH_LINTER_TIMEOUT_MS as for `hexagen sync`; arch validate default 300 s.
            timeout: resolveLinterTimeoutMs(
              process.env,
              DEFAULT_ARCH_VALIDATE_TIMEOUT_MS,
            ),
            maxBuffer: 32 * 1024 * 1024,
          },
        );
        linterExit = 0;
        stdout = String(result.stdout);
        stderr = String(result.stderr);
      } catch (e) {
        const err = e as { code?: unknown; stdout?: unknown; stderr?: unknown };
        linterExit = typeof err.code === "number" ? err.code : null;
        stdout = String(err.stdout ?? "");
        stderr = String(err.stderr ?? "");
      }
      outcome = classifyLintRun(linterExit, stdout, true);
      if (
        baseRef !== undefined &&
        outcome.status !== "could-not-run" &&
        !outcome.rulesLoosened
      ) {
        outcome = baseNotComparedOutcome(baseRef);
      }
    }
  }

  // Raw stderr is relayed only in --json mode; human mode renders the same
  // lines once, as the numbered list below — never both.
  if (json && stderr.trim()) {
    process.stderr.write(stderr.endsWith("\n") ? stderr : stderr + "\n");
  }

  if (json) {
    process.stdout.write(toArchValidateJson(outcome) + "\n");
    process.exitCode = outcome.exitCode;
    return;
  }

  if (outcome.status === "compliant") {
    console.log(
      "✅ Architecture is compliant (arch-linter: cross-context imports via manifest depends_on + linter-config, layer rules, subpath conventions, server markers, required communication).",
    );
    // A violation run already relays the linter's stderr, which names these.
    missingRootLines(outcome).forEach((line) => console.warn("⚠️  " + line));
    rulesLoosenedLines(outcome).forEach((line) =>
      console.warn("⚠️  Rule loosened: " + line),
    );
    const notCompared = rulesNotComparedReason(outcome);
    if (baseRef !== undefined && notCompared !== null) {
      console.warn("⚠️  Rules not compared with the base: " + notCompared);
    }
  } else if (outcome.status === "violations") {
    console.warn("⚠️  Architecture violations detected:\n");
    const lines = stderr.split("\n").filter((line) => line.trim() !== "");
    lines.forEach((line, i) => {
      console.warn(`  ${i + 1}. ${line}`);
    });
    console.log("");
  } else {
    console.error(
      "❌ Could not run the architecture linter — nothing was checked: " +
        outcome.reason,
    );
    const lines = stderr.split("\n").filter((line) => line.trim() !== "");
    lines.forEach((line, i) => {
      console.error(`  ${i + 1}. ${line}`);
    });
  }

  const summary = assumptionsSummary(outcome);
  if (summary !== null) {
    console.log("Assumptions: " + summary);
  }

  process.exitCode = outcome.exitCode;
}
