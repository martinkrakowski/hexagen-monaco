import fs from "node:fs/promises";
import path from "node:path";
import { ok, err, type Result } from "../domain/result.js";
import type { ImpactAnalysisRequest } from "./impact-analyzer.js";
import { ImpactAnalyzer } from "./impact-analyzer.js";
import { RefactoringEngine } from "./refactoring-engine.js";
import type { RefactoringResult } from "./refactoring-patterns/base-pattern.js";
import type { Manifest } from "../types/manifest.js";
import {
  ChangeRecorder,
  readText,
  type FileChange,
} from "./change-recorder.js";
import type { SyncJournal } from "../journal.js";
import {
  requireCleanTree,
  prepareDiffDir,
  saveDiff,
  commitFiles,
  uncommittedPaths,
  listPaths,
} from "./git-operations.js";
import { validate } from "./validation-suite.js";
import type {
  SafeRefactoringConfig,
  ValidationResult,
} from "./validation-suite.js";

interface SafeRefactoringResult extends RefactoringResult {
  validation: ValidationResult;
  /** The ignored file holding the diff of what was changed. */
  diffPath: string;
  committed: boolean;
}

/** What the rename wrote, and how to take it back. */
interface Changes {
  journal: SyncJournal;
  files: FileChange[];
  diffDir: string;
}

class SafeRefactoringOrchestrator {
  private impactAnalyzer: ImpactAnalyzer;
  private refactoringEngine: RefactoringEngine;

  constructor(
    private readonly workspaceRoot: string,
    private readonly manifest: Manifest,
  ) {
    this.impactAnalyzer = new ImpactAnalyzer(workspaceRoot, manifest);
    this.refactoringEngine = new RefactoringEngine(workspaceRoot);
  }

  async executeWithValidation(
    request: ImpactAnalysisRequest,
    config: SafeRefactoringConfig,
  ): Promise<Result<SafeRefactoringResult, Error>> {
    let changes: Changes | null = null;

    try {
      const clean = await requireCleanTree(this.workspaceRoot);
      if (!clean.success) {
        return err(clean.error);
      }

      const impactResult = await this.impactAnalyzer.analyze(request);
      if (!impactResult.success) {
        return err(impactResult.error);
      }

      const diffDir = await prepareDiffDir(this.workspaceRoot);
      if (!diffDir.success) {
        return err(diffDir.error);
      }

      const recorder = new ChangeRecorder();
      const refactoringResult = await this.refactoringEngine.execute(
        request,
        impactResult.value,
        recorder,
      );
      // Read right after the rename, so later steps add nothing to the set.
      changes = { ...recorder.changes(), diffDir: diffDir.value };

      if (!refactoringResult.success) {
        return this.fail(refactoringResult.error.message, changes);
      }
      const { success, errors } = refactoringResult.value;
      if (!success) {
        return this.fail(
          `Rename failed: ${errors.map((e) => e.message).join(", ")}`,
          changes,
        );
      }
      if (changes.files.length === 0) {
        return this.fail("Nothing was renamed: no file changed.", changes);
      }

      const validationResult = await validate(this.workspaceRoot, config);

      if (!validationResult.valid) {
        return this.fail(
          `Validation failed: ${validationResult.errors.join(", ")}`,
          changes,
        );
      }

      const diffPath = await saveDiff(
        this.workspaceRoot,
        changes.diffDir,
        "applied",
        changes.files,
      );

      if (config.autoCommit) {
        const commitResult = await commitFiles(
          this.workspaceRoot,
          changes.files,
          config.commitMessage ||
            `refactor: ${request.type} ${request.target} → ${request.newName || ""}`,
        );
        if (!commitResult.success) {
          // The rename passed validation, so it stays for the user to commit.
          return err(
            new Error(
              `The files were renamed but NOT committed. ${commitResult.error.message}\nDiff of the changes: ${diffPath}`,
            ),
          );
        }
      }

      return ok({
        ...refactoringResult.value,
        filesModified: changes.files.map((file) =>
          path.relative(this.workspaceRoot, file.path),
        ),
        validation: validationResult,
        diffPath,
        committed: config.autoCommit,
      });
    } catch (error) {
      if (changes) {
        return this.fail((error as Error).message, changes);
      }
      return err(error as Error);
    }
  }

  /** Save the diff, restore the files the rename wrote, and say so. */
  private async fail(
    reason: string,
    changes: Changes,
  ): Promise<Result<SafeRefactoringResult, Error>> {
    const lines = [reason];
    if (changes.files.length > 0) {
      try {
        const diffPath = await saveDiff(
          this.workspaceRoot,
          changes.diffDir,
          "rolled-back",
          changes.files,
        );
        lines.push(`Diff of what was rolled back: ${diffPath}`);
      } catch (error) {
        lines.push(`Could not save the diff: ${(error as Error).message}`);
      }

      const edited = changes.files.filter((file) => {
        try {
          return readText(file.path) !== file.after;
        } catch {
          return true;
        }
      });
      for (const file of edited) {
        lines.push(
          `Edited after the rename, rolled back too (the edit is in the diff): ${path.relative(this.workspaceRoot, file.path)}`,
        );
      }

      // The journal logs per file; the failures below carry what matters.
      const log = () => {};
      const outcome = await changes.journal.rollback(
        {
          info: log,
          warn: log,
          error: log,
          debug: log,
          errorWithException: log,
        },
        this.workspaceRoot,
      );
      // A file the rename removed comes back with default permissions.
      for (const file of changes.files) {
        if (file.mode === null) continue;
        await fs.chmod(file.path, file.mode).catch((error: Error) => {
          lines.push(`Permissions NOT restored: ${error.message}`);
        });
      }
      lines.push(
        `Restored ${outcome.restored} of ${outcome.attempted} changed file(s).`,
      );
      for (const failure of outcome.failures) {
        lines.push(
          `NOT restored: ${path.relative(this.workspaceRoot, failure.path)} (${failure.error})`,
        );
      }
    }

    const left = await uncommittedPaths(this.workspaceRoot).catch(() => []);
    if (left.length > 0) {
      lines.push(
        `Left in place (not written by the rename):\n${listPaths(left)}`,
      );
    }
    return err(new Error(lines.join("\n")));
  }

  static getDefaultConfig(): SafeRefactoringConfig {
    return {
      runBuild: true,
      runTypecheck: true,
      runArchLint: true,
      runTests: false,
      autoCommit: false,
      trust: false,
    };
  }

  static getFastConfig(): SafeRefactoringConfig {
    return {
      runBuild: false,
      runTypecheck: true,
      runArchLint: false,
      runTests: false,
      autoCommit: false,
      trust: false,
    };
  }

  static getFullConfig(): SafeRefactoringConfig {
    return {
      runBuild: true,
      runTypecheck: true,
      runArchLint: true,
      runTests: true,
      autoCommit: false,
      trust: false,
    };
  }
}

export {
  SafeRefactoringOrchestrator,
  type SafeRefactoringConfig,
  type SafeRefactoringResult,
  type ValidationResult,
};
