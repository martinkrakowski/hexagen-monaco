/* eslint-disable no-console */
import { Command } from "commander";
import { runRefactoring } from "./refactor-shared.js";

export function registerRenameUseCaseCommand(parent: Command): void {
  parent
    .command("rename-use-case")
    .description("Rename a use case class and update all references")
    .argument("<current-name>", "Current use case class name")
    .argument("<new-name>", "New use case class name")
    .option("--dry-run", "Preview changes without applying them")
    .option(
      "--trust",
      "Run this project's scripts (build, typecheck, lint:arch) to check the rename. Required unless --dry-run.",
    )
    .option("--skip-validation", "Skip validation suite (not recommended)")
    .option("--auto-commit", "Commit the renamed files on success")
    .option("--no-auto-commit", "Leave the changes uncommitted (default)")
    .action(async (currentName: string, newName: string, options) => {
      try {
        await runRefactoring(
          {
            type: "rename-use-case",
            target: currentName,
            newName,
          },
          {
            dryRun: options.dryRun,
            trust: options.trust === true,
            skipValidation: options.skipValidation,
            autoCommit: options.autoCommit ?? false,
          },
        );
      } catch (error) {
        console.error(
          "\n❌ Fatal error:",
          error instanceof Error ? error.message : String(error),
        );
        process.exit(1);
      }
    });
}
