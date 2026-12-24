import type {
  DriftFile,
  ProtectedRootFile,
  SyncRunSummary,
} from "../../results.js";
import type { OntologyCheck } from "./ontology-check.js";

/**
 * Schema version of the machine-readable line `hexagen sync --check --json`
 * prints (lane H2b). Bump on a breaking change. An added key is additive under the
 * compatibility policy (consumer-contract plan, H3), so it keeps the version.
 */
export const SYNC_CHECK_JSON_SCHEMA_VERSION = 1;

/** Machine-readable status of a `sync --check` run. */
export type SyncCheckStatus = "converged" | "drift" | "could-not-run";

/**
 * The one JSON line `hexagen sync --check --json` writes to stdout. Twelve
 * keys, `ontology` last, documented in this order; `pending`, `errors`,
 * `manifestMissing`, `timingsMs`, `files` and `protectedRoot` are `null` only
 * on the fatal path, where no summary exists to report. On the non-fatal paths `files`
 * is an array (empty when converged), sorted and workspace-relative.
 */
export interface SyncCheckJson {
  schemaVersion: number;
  command: "sync --check";
  status: SyncCheckStatus;
  exitCode: 0 | 1;
  pending: {
    created: number;
    updated: number;
    deleted: number;
    total: number;
  } | null;
  errors: number | null;
  manifestMissing: boolean | null;
  reason: string | null;
  /**
   * Per-phase timings, or `null` on the fatal path or when the summary has no
   * `phaseTimingsMs`. `total` is the run's overall duration
   * (`summary.durationMs`).
   */
  timingsMs: {
    gitStatus: number | null;
    preflight: number | null;
    generators: number;
    linter: number | null;
    total: number;
  } | null;
  /**
   * Per-file drift, sorted and workspace-relative, or `null` on the fatal
   * path. `[]` when converged.
   */
  files: DriftFile[] | null;
  /**
   * Protected root files that differ from the generated output, sorted, or
   * `null` on the fatal path. Listed with or without `--check-root`; only that
   * flag makes them `drift`. Never counted in `pending`, which is what a plain
   * `sync` would change.
   */
  protectedRoot: ProtectedRootFile[] | null;
  /**
   * The generated ontology files against their source, or `null` when the
   * manifest has no `ontology` key or the run ended before the check. Never
   * counted in `pending` or `files`: `sync` does not write these files.
   */
  ontology: OntologyCheck | null;
}

export interface SyncCheckJsonOptions {
  /** `--check-root`: a differing protected root file is `drift`. */
  checkRoot?: boolean;
  /** Result of the ontology check; absent or `null` when there is none. */
  ontology?: OntologyCheck | null;
}

/**
 * Build the JSON payload for `sync --check --json`. Exactly one of `summary` /
 * `fatalMessage` is normally defined; when both are undefined the run produced
 * no summary at all, which is treated as fatal (precedence rule 1).
 *
 * Precedence (the contract this lane implements):
 * 1. a fatal error (or no summary) → `could-not-run`, every summary field
 *    `null`, `reason` = the error message (or "sync produced no summary");
 * 2. `manifestMissing` → `could-not-run`, `reason` "manifest not found";
 * 3. `errors > 0` → `could-not-run`, `reason` "<n> generator failure(s)";
 * 4. an ontology check that could not run → `could-not-run`, `reason`
 *    "ontology: <why>";
 * 5. `totalOps > 0`, or `checkRoot` and a differing protected root file, or
 *    ontology drift → `drift`;
 * 6. otherwise → `converged`.
 *
 * `exitCode` is the process exit code: `0` only for `converged`, `1`
 * otherwise. The exit-code decision stays in cli.ts (A1 doctrine); this pure
 * builder only mirrors it so the printed line and the process agree.
 */
export function buildSyncCheckJson(
  summary: SyncRunSummary | undefined,
  fatalMessage: string | undefined,
  options: SyncCheckJsonOptions = {},
): SyncCheckJson {
  if (summary === undefined || fatalMessage !== undefined) {
    return {
      schemaVersion: SYNC_CHECK_JSON_SCHEMA_VERSION,
      command: "sync --check",
      status: "could-not-run",
      exitCode: 1,
      pending: null,
      errors: null,
      manifestMissing: null,
      reason: fatalMessage ?? "sync produced no summary",
      timingsMs: null,
      files: null,
      protectedRoot: null,
      ontology: null,
    };
  }

  const timingsMs = summary.phaseTimingsMs
    ? { ...summary.phaseTimingsMs, total: summary.durationMs }
    : null;

  const pending = {
    created: summary.created,
    updated: summary.updated,
    deleted: summary.deleted,
    total: summary.totalOps,
  };

  const protectedRoot = summary.protectedRoot ?? [];
  const ontology = options.ontology ?? null;

  if (summary.manifestMissing) {
    return {
      schemaVersion: SYNC_CHECK_JSON_SCHEMA_VERSION,
      command: "sync --check",
      status: "could-not-run",
      exitCode: 1,
      pending,
      errors: summary.errors,
      manifestMissing: true,
      reason: "manifest not found",
      timingsMs,
      files: summary.files ?? [],
      protectedRoot,
      ontology,
    };
  }

  if (summary.errors > 0) {
    return {
      schemaVersion: SYNC_CHECK_JSON_SCHEMA_VERSION,
      command: "sync --check",
      status: "could-not-run",
      exitCode: 1,
      pending,
      errors: summary.errors,
      manifestMissing: false,
      reason: `${summary.errors} generator failure(s)`,
      timingsMs,
      files: summary.files ?? [],
      protectedRoot,
      ontology,
    };
  }

  if (ontology?.status === "could-not-run") {
    return {
      schemaVersion: SYNC_CHECK_JSON_SCHEMA_VERSION,
      command: "sync --check",
      status: "could-not-run",
      exitCode: 1,
      pending,
      errors: summary.errors,
      manifestMissing: false,
      reason: `ontology: ${ontology.reason}`,
      timingsMs,
      files: summary.files ?? [],
      protectedRoot,
      ontology,
    };
  }

  const rootDrift = options.checkRoot === true && protectedRoot.length > 0;
  if (summary.totalOps > 0 || rootDrift || ontology?.status === "drift") {
    return {
      schemaVersion: SYNC_CHECK_JSON_SCHEMA_VERSION,
      command: "sync --check",
      status: "drift",
      exitCode: 1,
      pending,
      errors: summary.errors,
      manifestMissing: false,
      reason: null,
      timingsMs,
      files: summary.files ?? [],
      protectedRoot,
      ontology,
    };
  }

  return {
    schemaVersion: SYNC_CHECK_JSON_SCHEMA_VERSION,
    command: "sync --check",
    status: "converged",
    exitCode: 0,
    pending,
    errors: summary.errors,
    manifestMissing: false,
    reason: null,
    timingsMs,
    files: summary.files ?? [],
    protectedRoot,
    ontology,
  };
}
