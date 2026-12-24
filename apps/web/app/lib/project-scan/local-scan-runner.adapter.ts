import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, open, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { safeParseScanEnvelope, type ScanEnvelope } from "@hexagen/shared";
import { resolveInstallationRoot } from "./workspace-root";
import { scanWorkspaceBaseDir } from "./workspace-root";
import { classifyScanExit } from "./classify-scan-exit";
import { hexagenScanArgv, resolveHexagenBin } from "./hexagen-bin";
import { removeInstalledPackages, scanChildEnv } from "./scan-child";
import {
  cloneRepository,
  createCloneWorkspace,
  type CloneProgress,
  type RepoReference,
} from "./clone";
import {
  MAX_SCAN_ERROR_CHARS,
  MAX_SCAN_LAYOUT_EXCERPT_CHARS,
  MAX_SCAN_REPORT_CHARS,
  MAX_SCAN_STDIO_BYTES,
  SCAN_TIMEOUT_MS,
} from "./limits";
import { forwardScanFindings } from "./scan-findings";
import type {
  ScanFailure,
  ScanOutcome,
  ScanRunnerPort,
  ScanRunRequest,
} from "./scan-runner.port";
import { createServerPathHider, type HideServerPaths } from "./server-paths";
import type { ProjectScanResponse } from "./types";
import {
  DEFAULT_ZIP_UNPACK_LIMITS,
  EmptyZipError,
  DuplicateZipEntryError,
  InvalidZipError,
  ZipResourceLimitError,
  ZipSlipError,
  unpackZipToDir,
  type ZipUnpackLimits,
} from "./zip-unpack";

export {
  ZipSlipError,
  EmptyZipError,
  InvalidZipError,
  ZipResourceLimitError,
  DuplicateZipEntryError,
};

/**
 * Unpack a zip to a temp dir, or clone a public repository, and spawn
 * `hexagen scan --yes --root <tmp>` via execFile (argv array, no shell). Same
 * posix discipline as
 * {@link CliManifestLintAdapter}: no `exec`, no interpolated command string,
 * binary resolved from the monorepo root / package bin — not `process.cwd()`
 * of apps/web.
 *
 * The sibling CLI PR (`chore/import-and-scan-cli`) owns the `scan` command.
 * This adapter honours that argv contract and is unit-tested with a fake
 * execFile so the web path can land independently. The bounds on cloning live
 * in `./clone.ts`.
 */

const defaultExecFileAsync = promisify(execFile);

const MAXBUFFER_ERROR_CODE = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";

// `hexagen-report.md` first: that is the name `reportCommand` actually writes
// (packages/sync/src/commands/report/index.ts). Its absence here is why
// `reportMarkdown` was always null -- the probe list named three files the CLI
// has never produced. The legacy names are kept so an older CLI on a user's
// PATH still resolves, but they are now the fallback rather than the whole list.
const REPORT_CANDIDATES = [
  "hexagen-report.md",
  path.join(".architecture", "HEXAGEN-SCAN-REPORT.md"),
  path.join(".architecture", "scan-report.md"),
  "HEXAGEN-SCAN-REPORT.md",
] as const;

type ExecFileAsyncFn = (
  file: string,
  args: readonly string[],
  options: {
    cwd: string;
    timeout: number;
    maxBuffer: number;
    env: NodeJS.ProcessEnv;
  },
) => Promise<{ stdout: string; stderr: string }>;

interface ExecFailure extends Error {
  stderr?: string | Buffer;
  stdout?: string | Buffer;
  code?: number | string;
  killed?: boolean;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…` : text;
}

/** Read at most `maxChars` (plus one byte to detect truncation). Never slurps. */
async function readTextClipped(
  filePath: string,
  maxChars: number,
  hide: HideServerPaths,
): Promise<string> {
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(maxChars + 1);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    if (bytesRead <= maxChars) return hide(text);
    // Hiding can shorten the text to below the limit, so the mark that says
    // "there is more" cannot be left to `clip`.
    return `${hide(text, true).slice(0, maxChars)}\n…`;
  } finally {
    await handle.close();
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stdioOf(failure: ExecFailure): { stdout: string; stderr: string } {
  return {
    stdout: failure.stdout ? String(failure.stdout) : "",
    stderr: failure.stderr ? String(failure.stderr) : "",
  };
}

/** Like `clip`, but an empty text is no text. */
function clipPresent(text: string | null, max: number): string | null {
  return text === null || text.length === 0 ? null : clip(text, max);
}

/** Shown when the scan ran, but what it reported cannot be read. */
const UNREADABLE_RESULT =
  "hexagen scan finished, but its result could not be read. This does not say whether the project passes.";

/**
 * The LAST line that starts with `{`, not the whole of stdout. `hexagen scan`
 * prints its human next-steps first and appends the envelope, so requiring
 * stdout to *begin* with `{` meant this never fired against the real CLI. Same
 * shape as parseLintJson, which reads `hexagen-lint --json` this way.
 *
 * The CLI prints this line on success and on failure, so a missing one is as
 * unreadable as a broken one.
 */
function readEnvelope(stdout: string): ScanEnvelope | "unreadable" {
  const line = stdout
    .split(/\r?\n/)
    .map((candidate) => candidate.trim())
    .filter((candidate) => candidate.startsWith("{"))
    .at(-1);
  if (line === undefined) return "unreadable";
  try {
    const parsed = safeParseScanEnvelope(JSON.parse(line));
    return parsed.success ? parsed.data : "unreadable";
  } catch {
    return "unreadable";
  }
}

async function collectArtifacts(
  /** The folder to fall back to, or `null` to read the envelope only. */
  root: string | null,
  stdout: string,
  stderr: string,
  envelope: ScanEnvelope | null,
  hide: HideServerPaths,
): Promise<{
  layoutExcerpt: string | null;
  layoutTooLarge: boolean;
  filesScanned: number | null;
  reportMarkdown: string | null;
  parsedError: string | null;
}> {
  // An upload shows an empty text as it is; a clone shows none.
  const clipped = root === null ? clipPresent : clip;
  let layoutTooLarge = false;
  let layoutExcerpt: string | null = null;
  let filesScanned: number | null = null;
  let reportMarkdown: string | null = null;
  let parsedError: string | null = null;

  if (envelope !== null) {
    if (typeof envelope.layout === "string") {
      const layout = hide(envelope.layout);
      layoutTooLarge = layout.length > MAX_SCAN_LAYOUT_EXCERPT_CHARS;
      layoutExcerpt = clipped(layout, MAX_SCAN_LAYOUT_EXCERPT_CHARS);
    }
    filesScanned = envelope.filesScanned ?? null;
    if (typeof envelope.reportMarkdown === "string") {
      reportMarkdown = clipped(
        hide(envelope.reportMarkdown),
        MAX_SCAN_REPORT_CHARS,
      );
    }
    if (typeof envelope.error === "string") {
      parsedError = clip(hide(envelope.error), MAX_SCAN_ERROR_CHARS);
    }
  }

  if (root !== null && layoutExcerpt === null) {
    try {
      layoutExcerpt = await readTextClipped(
        path.join(root, ".architecture", "layout.yaml"),
        MAX_SCAN_LAYOUT_EXCERPT_CHARS,
        hide,
      );
    } catch {
      // layout.yaml is optional until the CLI writes it.
    }
  }

  if (root !== null && reportMarkdown === null) {
    for (const rel of REPORT_CANDIDATES) {
      try {
        reportMarkdown = await readTextClipped(
          path.join(root, rel),
          MAX_SCAN_REPORT_CHARS,
          hide,
        );
        break;
      } catch {
        // try next candidate
      }
    }
  }

  if (root !== null && filesScanned === null) {
    const match = `${stdout}\n${stderr}`.match(/Files scanned:\s*(\d+)/i);
    if (match) filesScanned = Number(match[1]);
  }

  return {
    layoutExcerpt,
    layoutTooLarge,
    filesScanned,
    reportMarkdown,
    parsedError,
  };
}

export class LocalScanRunner implements ScanRunnerPort {
  private readonly execFileAsync: ExecFileAsyncFn;
  private readonly resolveBin: (root: string) => string | null;
  private readonly execPath: string;

  constructor(
    private readonly workspaceRoot: string,
    execFileAsyncFn?: ExecFileAsyncFn,
    resolveBinFn?: (root: string) => string | null,
    execPath: string = process.execPath,
  ) {
    this.execFileAsync =
      execFileAsyncFn ?? (defaultExecFileAsync as unknown as ExecFileAsyncFn);
    this.resolveBin = resolveBinFn ?? resolveHexagenBin;
    this.execPath = execPath;
  }

  static fromMonorepoRoot(execFileAsyncFn?: ExecFileAsyncFn): LocalScanRunner {
    return new LocalScanRunner(resolveInstallationRoot(), execFileAsyncFn);
  }

  async run(request: ScanRunRequest): Promise<ScanOutcome> {
    const { source, projectName } = request;
    return source.kind === "zip"
      ? this.scanZip({
          zip: source.bytes,
          projectName,
          unpackLimits: source.unpackLimits,
        })
      : this.scanRepository(source.reference, request);
  }

  async scanZip(input: {
    zip: Buffer;
    projectName: string;
    unpackLimits?: ZipUnpackLimits;
  }): Promise<ScanOutcome> {
    let dir: string;
    const appDirs = [this.workspaceRoot, resolveInstallationRoot()];
    let hide = await createServerPathHider([], appDirs);
    try {
      // Under the application root, never `os.tmpdir()`. See `workspace-root.ts`.
      const baseDir = scanWorkspaceBaseDir();
      hide = await createServerPathHider([], [baseDir, ...appDirs]);
      dir = await mkdtemp(path.join(baseDir, "hexagen-scan-"));
      hide = await createServerPathHider([dir], [baseDir, ...appDirs]);
    } catch (error) {
      return failed(
        "workspace",
        couldNotRun(input.projectName, null, {
          errorMessage: hide(
            `Could not stage the zip for scanning: ${messageOf(error)}`,
          ),
        }),
      );
    }

    // The project gets a folder of its own inside the workspace, as a clone
    // does, so the folder above it holds nothing but this scan.
    const projectDir = path.join(dir, "project");
    try {
      try {
        await mkdir(projectDir);
        hide = await createServerPathHider(
          [projectDir, dir],
          [path.dirname(dir), ...appDirs],
        );
        await unpackZipToDir(
          input.zip,
          projectDir,
          input.unpackLimits ?? DEFAULT_ZIP_UNPACK_LIMITS,
        );
      } catch (error) {
        if (error instanceof ZipSlipError) {
          return {
            kind: "rejected",
            reason: "zip-slip",
            message: error.message,
          };
        }
        if (error instanceof DuplicateZipEntryError) {
          // Explicitly rejected, not "could not run". A duplicate normalized
          // entry name is a crafted archive attempting to overwrite an earlier
          // entry -- surfacing it as a transient scan failure (HTTP 200
          // could-not-run) would hide a deliberate attack behind a shrug.
          return {
            kind: "rejected",
            reason: "duplicate-zip-entry",
            message: error.message,
          };
        }
        if (error instanceof InvalidZipError) {
          return {
            kind: "rejected",
            reason: "invalid-zip",
            message: error.message,
          };
        }
        if (error instanceof ZipResourceLimitError) {
          return {
            kind: "rejected",
            reason: "zip-too-large",
            message: error.message,
          };
        }
        return failed(
          "scan",
          couldNotRun(input.projectName, null, {
            errorMessage: hide(messageOf(error)),
          }),
        );
      }

      return await this.scanFolder(projectDir, input.projectName, {
        hider: async () => hide,
        readProjectFiles: true,
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async scanRepository(
    reference: RepoReference,
    { projectName, signal, onProgress }: ScanRunRequest,
  ): Promise<ScanOutcome> {
    const created = await createCloneWorkspace();
    if (!created.ok) {
      return failed("workspace", couldNotRun(projectName, null), {
        detail: created.failure.reason,
        orphanedAt: created.failure.orphanedAt,
        rollbackReason: created.failure.rollbackReason,
      });
    }
    const workspace = created.workspace;

    try {
      onProgress?.({ type: "stage-start", stage: "clone" });
      const cloneStartedAt = Date.now();
      const clone = await cloneRepository({
        reference,
        workspace,
        signal,
        onProgress: ({ line, receivedBytes }: CloneProgress) => {
          onProgress?.({ type: "chunk", line, receivedBytes });
        },
      });
      if (!clone.ok) {
        return failed("clone", couldNotRun(projectName, null), {
          code: clone.code,
          detail: clone.detail,
        });
      }
      onProgress?.({
        type: "stage-complete",
        stage: "clone",
        durationMs: Date.now() - cloneStartedAt,
      });

      if (signal?.aborted) return { kind: "cancelled" };

      onProgress?.({ type: "stage-start", stage: "scan" });
      const scanStartedAt = Date.now();
      const repoDir = workspace.repoDir;
      const outcome = await this.scanFolder(repoDir, projectName, {
        // Built only once there is a result to show.
        hider: () =>
          createServerPathHider(
            [repoDir, path.dirname(repoDir)],
            [resolveInstallationRoot()],
          ),
        readProjectFiles: false,
      });
      if (outcome.kind === "scanned" && !outcome.failure) {
        onProgress?.({
          type: "stage-complete",
          stage: "scan",
          durationMs: Date.now() - scanStartedAt,
        });
      }
      return outcome;
    } finally {
      // Success, failed clone, timeout, throw or abort: the folder is removed.
      await workspace.cleanup();
    }
  }

  /**
   * Run the scan over a staged folder, the same way for both sources.
   *
   * `readProjectFiles`: an upload also takes the layout, report and file count
   * from the folder or the output when the envelope leaves them out. A clone
   * does not.
   */
  private async scanFolder(
    projectDir: string,
    projectName: string,
    options: {
      hider: () => Promise<HideServerPaths>;
      readProjectFiles: boolean;
    },
  ): Promise<ScanOutcome> {
    const bin = this.resolveBin(this.workspaceRoot);
    if (bin === null) {
      return failed(
        "scan",
        couldNotRun(projectName, null, {
          errorMessage:
            "hexagen CLI was not found on the server. Scan needs the workspace hexagen binary.",
        }),
        { detail: "hexagen binary not found on the server" },
      );
    }

    try {
      await removeInstalledPackages(projectDir);
    } catch (error) {
      const hide = await options.hider();
      return failed(
        "scan",
        couldNotRun(projectName, null, {
          errorMessage: hide(messageOf(error)),
        }),
        { detail: "the folder could not be prepared for the scan" },
      );
    }

    const { file, args } = hexagenScanArgv(bin, projectDir, this.execPath);
    let stdout = "";
    let stderr = "";
    let exitCode: number | string | null = 0;
    let timedOut = false;

    try {
      // 45s child vs 60s route maxDuration — unpack, cleanup, and JSON
      // must still fit after execFile returns (including on timeout).
      const result = await this.execFileAsync(file, args, {
        cwd: projectDir,
        timeout: SCAN_TIMEOUT_MS,
        maxBuffer: MAX_SCAN_STDIO_BYTES,
        env: scanChildEnv(projectDir),
      });
      stdout = result.stdout ?? "";
      stderr = result.stderr ?? "";
    } catch (error) {
      const failure = error as ExecFailure;
      if (failure.code === MAXBUFFER_ERROR_CODE) {
        return failed(
          "scan",
          couldNotRun(projectName, null, {
            errorMessage: `hexagen scan output exceeded ${MAX_SCAN_STDIO_BYTES} bytes and was truncated; the report is incomplete.`,
          }),
          { detail: "scan output exceeded the stdio buffer" },
        );
      }
      timedOut = failure.killed === true;
      const stdio = stdioOf(failure);
      stdout = stdio.stdout;
      stderr = stdio.stderr;
      exitCode = failure.code ?? null;
    }

    const verdict = classifyScanExit(exitCode);
    const numericExit = typeof exitCode === "number" ? exitCode : null;
    const read = readEnvelope(stdout);
    const envelope = read === "unreadable" ? null : read;
    const timeout: Partial<ScanFailure> = timedOut
      ? { code: "timeout", detail: `scan exceeded ${SCAN_TIMEOUT_MS}ms` }
      : {};
    if (envelope === null && verdict !== "could-not-run") {
      // The exit code alone is no verdict. No fallback either: files read
      // beside a result that cannot be read would look like that result.
      return failed(
        "scan",
        couldNotRun(projectName, numericExit, {
          errorMessage: UNREADABLE_RESULT,
        }),
        { detail: "the scan result could not be read", ...timeout },
      );
    }

    // Before any clip: a path that the limit cut in two would no longer match.
    const hide = await options.hider();
    const artifacts = await collectArtifacts(
      options.readProjectFiles ? projectDir : null,
      stdout,
      stderr,
      envelope,
      hide,
    );
    const errorMessage =
      verdict === "could-not-run"
        ? artifacts.parsedError ||
          hide(stderr).trim() ||
          hide(stdout).trim() ||
          "hexagen scan could not run."
        : artifacts.parsedError;
    // The linter may resolve links, so the folder can go by two names.
    const resolvedDir = await realpath(projectDir).catch(() => projectDir);

    const result: ProjectScanResponse = {
      verdict,
      exitCode: numericExit,
      projectName,
      layoutExcerpt: artifacts.layoutExcerpt,
      layoutTooLarge: artifacts.layoutTooLarge,
      filesScanned: artifacts.filesScanned,
      reportMarkdown: artifacts.reportMarkdown,
      errorMessage: clipPresent(errorMessage, MAX_SCAN_ERROR_CHARS),
      findings: forwardScanFindings(
        envelope?.findings,
        [resolvedDir, projectDir],
        hide,
      ),
    };
    return verdict === "could-not-run"
      ? failed("scan", result, {
          // Log-only. The CLI's own message can name the scanned folder.
          detail: envelope?.error ?? `hexagen scan exited ${String(exitCode)}`,
          ...timeout,
        })
      : { kind: "scanned", result };
  }
}

function failed(
  step: ScanFailure["step"],
  result: ProjectScanResponse,
  extra: Partial<ScanFailure> = {},
): ScanOutcome {
  return {
    kind: "scanned",
    result,
    failure: {
      code: "scan_could_not_run",
      step,
      detail: result.errorMessage ?? "the scan could not run",
      ...extra,
    },
  };
}

function couldNotRun(
  projectName: string,
  exitCode: number | null,
  extra: { errorMessage: string | null } = { errorMessage: null },
): ProjectScanResponse {
  return {
    verdict: "could-not-run",
    exitCode,
    projectName,
    layoutExcerpt: null,
    filesScanned: null,
    reportMarkdown: null,
    errorMessage: extra.errorMessage,
  };
}
