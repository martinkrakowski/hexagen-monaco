export interface SafeRefactoringConfig {
  runBuild: boolean;
  runTypecheck: boolean;
  runArchLint: boolean;
  runTests: boolean;
  autoCommit: boolean;
  /** Allows build, typecheck and test, which are the project's scripts. */
  trust: boolean;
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
import { toolLinterCommand } from "../arch-linter-bin.js";

const execFileAsync = promisify(execFile);

/** Per output stream. `yarn test` can print more than Node's 1 MiB default. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

function runYarn(
  script: "build" | "typecheck" | "test",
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

  const projectScript = async (
    script: "build" | "typecheck" | "test",
    passed: "buildPassed" | "typecheckPassed" | "testsPassed",
    label: string,
    timeout: number,
  ) => {
    const fail = (message: string) => {
      result[passed] = false;
      result.valid = false;
      result.errors.push(message);
    };
    if (config.trust !== true) {
      fail(`${label} not started: --trust was not set`);
      return;
    }
    try {
      await runYarn(script, workspaceRoot, timeout);
    } catch (error) {
      fail(`${label} failed: ${(error as Error).message}`);
    }
  };

  if (config.runBuild) {
    await projectScript("build", "buildPassed", "Build", 120_000);
  }

  if (config.runTypecheck) {
    await projectScript("typecheck", "typecheckPassed", "Typecheck", 120_000);
  }

  if (config.runArchLint) {
    const command = toolLinterCommand(workspaceRoot);
    if (command === null) {
      result.archLintPassed = false;
      result.valid = false;
      result.errors.push(
        "Arch lint not started: the linter installed with this tool was not found",
      );
    } else {
      try {
        await execFileAsync(command.file, command.args, {
          cwd: workspaceRoot,
          timeout: 60_000,
          maxBuffer: MAX_OUTPUT_BYTES,
          shell: false,
        });
      } catch (error) {
        result.archLintPassed = false;
        result.valid = false;
        result.errors.push(`Arch lint failed: ${(error as Error).message}`);
      }
    }
  }

  if (config.runTests) {
    await projectScript("test", "testsPassed", "Tests", 300_000);
  }

  return result;
}

export { validate };
