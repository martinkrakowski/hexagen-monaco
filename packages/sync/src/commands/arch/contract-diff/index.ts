import { findProjectRoot } from "../../shared/project-root.js";
import {
  fileChanges,
  manifestChanges,
  type ContractChange,
} from "./classify.js";
import { collectChange, type CollectedChange } from "./collect.js";

export const ARCH_DIFF_JSON_SCHEMA_VERSION = 1;

export interface ContractDiffOutcome {
  status: "implementation-only" | "changes-a-contract" | "could-not-run";
  /** ADR-0072: 0 implementation only, 1 changes a contract, 2 could not run. */
  exitCode: 0 | 1 | 2;
  /** The commit compared against; null when it could not run. */
  base: string | null;
  filesChanged: number | null;
  changes: ContractChange[] | null;
  /** Why it could not run; null otherwise. */
  reason: string | null;
}

/**
 * Everything that can report a contract change. Another comparison, such as one
 * that says whether a rule was loosened, is one more entry here.
 */
const COMPARISONS: readonly ((c: CollectedChange) => ContractChange[])[] = [
  (c) => fileChanges(c.set),
  (c) =>
    c.manifestBefore === null
      ? []
      : manifestChanges(c.manifestBefore, c.manifestAfter),
];

/** Never throws: a failure is `could-not-run`. */
export async function runContractDiff(
  from: string,
  ref: string,
): Promise<ContractDiffOutcome> {
  try {
    const root = findProjectRoot(from);
    if (root === null) {
      throw new Error(`no .architecture/manifest.yaml found from ${from}`);
    }
    const collected = await collectChange(root, ref);
    const changes = COMPARISONS.flatMap((compare) => compare(collected));
    return {
      status: changes.length > 0 ? "changes-a-contract" : "implementation-only",
      exitCode: changes.length > 0 ? 1 : 0,
      base: collected.commit,
      filesChanged: collected.set.files.length,
      changes,
      reason: null,
    };
  } catch (e) {
    return {
      status: "could-not-run",
      exitCode: 2,
      base: null,
      filesChanged: null,
      changes: null,
      reason: e instanceof Error ? e.message : String(e),
    };
  }
}

/** The one stdout line of `--json`. */
export function toContractDiffJson(outcome: ContractDiffOutcome): string {
  const { status, exitCode, ...rest } = outcome;
  return JSON.stringify({
    schemaVersion: ARCH_DIFF_JSON_SCHEMA_VERSION,
    command: "arch diff",
    status,
    exitCode,
    // Also true when it could not run: a caller that reads only this key must
    // never take "unknown" for "implementation only".
    changesContract: exitCode !== 0,
    ...rest,
  });
}

export function renderContractDiff(outcome: ContractDiffOutcome): string {
  if (outcome.changes === null) {
    return `Could not classify the change; treat it as changing a contract: ${outcome.reason}`;
  }
  const against = `${outcome.filesChanged} file(s) changed since ${outcome.base?.slice(0, 12)}`;
  if (outcome.changes.length === 0) return `Implementation only (${against}).`;
  return [
    `Changes a contract (${against}):`,
    ...outcome.changes.map((c) => `  ${c.area}  ${c.file}: ${c.detail}`),
  ].join("\n");
}
