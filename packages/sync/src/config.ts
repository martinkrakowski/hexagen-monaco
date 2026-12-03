import type { Manifest } from "./types/manifest.js";
import type { SyncJournal } from "./journal.js";
import { LogLevel, type LoggerPort, type LoggerConfig } from "@hexagen/shared";

export type { LoggerPort, LoggerConfig };

interface LoggerOptions {
  minLevel?: LogLevel;
  includeTimestamps?: boolean;
}

function createPrefixedLogger(
  prefix: string,
  options: LoggerOptions = {},
): LoggerPort {
  const minLevel = options.minLevel ?? LogLevel.INFO;
  const includeTimestamps = options.includeTimestamps ?? true;

  const levels = [LogLevel.DEBUG, LogLevel.INFO, LogLevel.WARN, LogLevel.ERROR];
  const currentLevelIndex = levels.indexOf(minLevel);

  function shouldLog(level: LogLevel): boolean {
    const messageLevelIndex = levels.indexOf(level);
    return messageLevelIndex >= currentLevelIndex;
  }

  function formatMessage(level: LogLevel, message: string): string {
    const timestamp = includeTimestamps ? new Date().toISOString() : "";
    return timestamp
      ? `${timestamp} [${level}] ${prefix} ${message}`
      : `[${level}] ${prefix} ${message}`;
  }

  return {
    error: (msg, ctx) => {
      if (!shouldLog(LogLevel.ERROR)) return;
      console.error(formatMessage(LogLevel.ERROR, msg), ctx ?? "");
    },
    warn: (msg, ctx) => {
      if (!shouldLog(LogLevel.WARN)) return;
      console.warn(formatMessage(LogLevel.WARN, msg), ctx ?? "");
    },
    info: (msg, ctx) => {
      if (!shouldLog(LogLevel.INFO)) return;
      console.info(formatMessage(LogLevel.INFO, msg), ctx ?? "");
    },
    debug: (msg, ctx) => {
      if (!shouldLog(LogLevel.DEBUG)) return;
      console.debug(formatMessage(LogLevel.DEBUG, msg), ctx ?? "");
    },
    errorWithException: (err, msg, ctx) => {
      const errorMessage =
        msg ?? (err instanceof Error ? err.message : String(err));
      const errorContext = {
        ...ctx,
        exceptionType: err instanceof Error ? err.constructor.name : "unknown",
      };
      console.error(formatMessage(LogLevel.ERROR, errorMessage), errorContext);
      if (err instanceof Error && err.stack) {
        console.error(err.stack);
      }
    },
  };
}

const internalLogger = createPrefixedLogger("[sync]");

// Flags-only (what parseArgs can provide)
export interface SyncFlags {
  dryRun: boolean;
  force: boolean;
  forceRoot: boolean;
  allowDirty: boolean;
  strict: boolean;
  /** Mode is set programmatically (not via CLI). Use 'self-regen' for CLI, 'external' for API-driven generation */
  mode: "self-regen" | "external";
  /**
   * Optional `--only` scope patterns. When non-empty, the engine writes only
   * files whose workspace-relative path matches one of these (see
   * {@link matchesScope}); all others are skipped. Conservative direct-targets
   * semantics — no dependency fan-out. Undefined/empty means "no filter".
   */
  only?: string[];
  /**
   * Optional migration-report destination, resolved against the workspace
   * root (absolute paths allowed; parent dirs are created on write). Real
   * runs default to SYNC-MIGRATION-REPORT.md when unset; under --dry-run the
   * report file is skipped entirely UNLESS this is set — `--report <path>` is
   * the explicit opt-in to write a preview report.
   */
  report?: string;
  /**
   * `--check` (CI drift gate): the CLI resolves it to dryRun AND sets this
   * marker. Only a `--check` run may consult or persist the incremental
   * input-hash cache (issue #907) — plain `--dry-run` previews never touch
   * the cache, and real runs never do (they must regenerate regardless).
   * Optional so hand-built test configs keep working; the engine treats an
   * unset `check` as `false`.
   */
  check?: boolean;
  /**
   * `--since <git-ref>`: scope a `--check` run to the bounded contexts with
   * changed files since the ref. Any resolution failure (bad ref, missing
   * git, non-git directory, parse error) or a change touching global config
   * (`.architecture/**`, root config, `apps/**`, unknown packages) fails
   * CLOSED to a full check — never a skipped-work "converged". Ignored
   * outside `--check`.
   */
  since?: string;
  logger: LoggerPort;
}

// Full runtime config (after augmentation)
export interface SyncConfig extends SyncFlags {
  manifest: Manifest;
  workspaceRoot: string;
  /**
   * Per-run mutation journal (PR-B1, RCA #4). Set by the engine; every site
   * that actually mutates a file records its pre-image here BEFORE writing or
   * deleting, so a failed run can restore exactly what sync touched — never a
   * git-wide reset. Optional so hand-built test configs (and the journal-less
   * call paths in tests) keep working; sites use `config.journal?.record…`.
   */
  journal?: SyncJournal;
}

export function parseArgs(rawArgs: string[]): SyncFlags {
  const args = rawArgs.slice(2);

  const flags: SyncFlags = {
    force: false,
    forceRoot: false,
    allowDirty: false,
    dryRun: false,
    strict: false,
    mode: "self-regen",
    logger: internalLogger,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    switch (arg) {
      case "--force":
      case "-f":
        flags.force = true;
        break;

      case "--force-root":
        flags.forceRoot = true;
        break;

      case "--dry-run":
      case "--dry":
        flags.dryRun = true;
        break;

      case "--strict":
        flags.strict = true;
        break;

      case "--allow-dirty":
        flags.allowDirty = true;
        break;

      case "--check":
        // Mirror the CLI boundary: --check implies dry-run. The `check`
        // marker additionally unlocks the incremental input-hash cache
        // (issue #907) — plain --dry-run never touches the cache.
        flags.check = true;
        flags.dryRun = true;
        break;

      // Same lenient shape as --report (review #315): a malformed optional
      // flag warns instead of dying — parseArgs serves programmatic/test
      // callers; the commander front door hard-errors on a missing value.
      case "--since": {
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags.since = args[++i];
        } else {
          flags.logger.warn("--since requires a git ref argument — ignored");
        }
        break;
      }

      // Lenient on a missing value (warn + skip) where the commander front
      // door hard-errors on `--report <path>` — deliberate divergence:
      // parseArgs serves programmatic/test callers that shouldn't die on a
      // malformed optional flag (review #315).
      case "--report": {
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags.report = args[++i];
        } else {
          flags.logger.warn("--report requires a path argument — ignored");
        }
        break;
      }

      case "--only": {
        // Collect following non-flag tokens as scope patterns (supports both
        // `--only a b` and repeated `--only a --only b`).
        const patterns: string[] = [];
        while (i + 1 < args.length && !args[i + 1].startsWith("-")) {
          patterns.push(args[++i]);
        }
        flags.only = [...(flags.only ?? []), ...patterns];
        break;
      }

      default:
        if (arg.startsWith("-")) {
          flags.logger.warn(`Unknown flag ignored: ${arg}`);
        }
        break;
    }
  }

  return flags;
}
