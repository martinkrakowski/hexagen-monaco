export interface SafeRefactoringConfig {
  runBuild: boolean;
  runTypecheck: boolean;
  runArchLint: boolean;
  runTests: boolean;
  autoCommit: boolean;
  commitMessage?: string;
}

export interface ValidationResult {
  valid: boolean;
  buildPassed: boolean;
  typecheckPassed: boolean;
  archLintPassed: boolean;
  testsPassed: boolean;
  errors: string[];
}

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Per output stream. `yarn test` can print more than Node's 1 MiB default. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

function runYarn(
  script: "build" | "typecheck" | "lint:arch" | "test",
  cwd: string,
  timeout: number,
) {
  // On Windows `yarn` is a `.cmd` shim, which only a shell can start. The
  // command is then one of the constants above, so no outside value reaches it.
  const shell = process.platform === "win32";
  return execFileAsync(
    shell ? `yarn ${script}` : "yarn",
    shell ? [] : [script],
    { cwd, timeout, maxBuffer: MAX_OUTPUT_BYTES, shell },
  );
}

async function validate(
  workspaceRoot: string,
  config: SafeRefactoringConfig,
): Promise<ValidationResult> {
  const result: ValidationResult = {
    valid: true,
    buildPassed: true,
    typecheckPassed: true,
    archLintPassed: true,
    testsPassed: true,
    errors: [],
  };

  if (config.runBuild) {
    try {
      await runYarn("build", workspaceRoot, 120_000);
    } catch (error) {
      result.buildPassed = false;
      result.valid = false;
      result.errors.push(`Build failed: ${(error as Error).message}`);
    }
  }

  if (config.runTypecheck) {
    try {
      await runYarn("typecheck", workspaceRoot, 120_000);
    } catch (error) {
      result.typecheckPassed = false;
      result.valid = false;
      result.errors.push(`Typecheck failed: ${(error as Error).message}`);
    }
  }

  if (config.runArchLint) {
    try {
      await runYarn("lint:arch", workspaceRoot, 60_000);
    } catch (error) {
      result.archLintPassed = false;
      result.valid = false;
      result.errors.push(`Arch lint failed: ${(error as Error).message}`);
    }
  }

  if (config.runTests) {
    try {
      await runYarn("test", workspaceRoot, 300_000);
    } catch (error) {
      result.testsPassed = false;
      result.valid = false;
      result.errors.push(`Tests failed: ${(error as Error).message}`);
    }
  }

  return result;
}

export { validate };
