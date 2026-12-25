// preflight.ts – ensure dependencies are built before sync
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { SyncConfig } from "./config.js";

const execFileAsync = promisify(execFile);

// 10MB buffer to handle turbo's verbose output
const MAX_BUFFER = 1024 * 1024 * 10;

/**
 * The program and argument list for the build. On win32 `npx` is a `.cmd`
 * file, so npm's npx entry point is run with the current Node binary.
 */
function buildCommand(): [string, string[]] {
  const turboArgs = ["turbo", "run", "build"];
  if (process.platform !== "win32") return ["npx", turboArgs];
  const npxCli = path.join(
    path.dirname(process.execPath),
    "node_modules",
    "npm",
    "bin",
    "npx-cli.js",
  );
  return [process.execPath, [npxCli, ...turboArgs]];
}

/**
 * Runs a full build for all packages that have stale source files.
 * For simplicity we invoke the monorepo turbo build which will rebuild any out‑of‑date packages.
 * `options.skip` skips the build and leaves it to the gate.
 * The build starts only when `options.trust` is true; a real run without it
 * (and without `skip`) throws.
 */
export async function ensureDependenciesBuilt(
  config: SyncConfig,
  options: { skip?: boolean; trust?: boolean } = {},
): Promise<void> {
  const { logger, dryRun } = config;

  if (dryRun) {
    logger.info("Pre‑flight: skipping build in dry-run mode");
    return;
  }

  if (options.skip) {
    logger.info(
      "Preflight: build skipped (--no-preflight); the build is left to the gate",
    );
    return;
  }

  if (options.trust !== true) {
    throw new Error(
      "Sync runs the project's build only when --trust is passed. Pass --trust to run the build, or --no-preflight to skip it.",
    );
  }

  logger.info("Pre‑flight: ensuring package dependencies are up‑to‑date...");
  try {
    // Turbo will only rebuild packages that need it based on timestamps.
    // The build runs in workspaceRoot, not process.cwd().
    const [file, args] = buildCommand();
    const { stdout, stderr } = await execFileAsync(file, args, {
      shell: false,
      cwd: config.workspaceRoot,
      maxBuffer: MAX_BUFFER,
    });
    if (stdout) logger.debug(stdout);
    if (stderr) logger.warn(stderr);
    logger.info("Pre‑flight build completed.");
  } catch (err: unknown) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const errorDetails = e.stderr || e.stdout || e.message || String(err);
    logger.error(`Pre-flight build failed. Aborting sync.`);
    logger.error(`Build error: ${errorDetails}`);
    throw new Error("Preflight build failed — sync aborted");
  }
}
