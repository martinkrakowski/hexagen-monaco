#!/usr/bin/env node
/* eslint-disable no-console */

import { Command } from "commander";
import { SyncEngine } from "./sync-engine.js";
import { listCommand, validateCommand } from "./commands/arch/index.js";
import { portCommander } from "./commands/arch/port.js";
import { contextCommander } from "./commands/arch/context/command.js";
import { removeCommander } from "./commands/arch/remove.js";
import { diffCommander } from "./commands/arch/diff.js";
import { holesCommander } from "./commands/arch/holes/index.js";
import {
  listTemplatesCommand,
  templateInfoCommand,
} from "./commands/templates/index.js";
import { addTemplateCommand } from "./commands/add/index.js";
import { removeTemplateCommand } from "./commands/remove/index.js";
import { validateTemplatesCommand } from "./commands/add/validate.js";
import { editCommander } from "./commands/arch/edit.js";
import { refactorCommander } from "./commands/arch/refactor.js";
import { manifestCommander } from "./commands/manifest/index.js";
import { adoptCommander } from "./commands/adopt/index.js";
import { bootstrapCommander } from "./commands/bootstrap/index.js";
import { scanCommander } from "./commands/scan/index.js";
import { observeCommander } from "./commands/observe/index.js";
import { evidenceCommander } from "./commands/evidence/index.js";
import { sliceCommander } from "./commands/slice/index.js";
import { contractCommander } from "./commands/contract/index.js";
import { workbookCommander } from "./commands/workbook/index.js";
import { grantCommander } from "./commands/grant/index.js";
import { ontologyCommander } from "./commands/ontology/index.js";
import { runReportCommand } from "./commands/report/index.js";
import { resolveToolchainVersion } from "./toolchain-version.js";
import type { SyncRunSummary } from "./results.js";
import { buildSyncCheckJson } from "./commands/sync/check-json.js";
import { describeProtectedRoot } from "./commands/sync/protected-root.js";
import {
  checkOntologyOutput,
  describeOntologyCheck,
  type OntologyCheck,
} from "./commands/sync/ontology-check.js";
import type { LoggerPort } from "@hexagen/shared";

function createLogger(toStderr = false): LoggerPort {
  const out = toStderr ? console.error : console.log;
  return {
    error: (msg, ctx) => console.error(`[sync] ${msg}`, ctx ?? ""),
    warn: (msg, ctx) => console.warn(`[sync] ${msg}`, ctx ?? ""),
    info: (msg, ctx) => out(`[sync] ${msg}`, ctx ?? ""),
    debug: (msg, ctx) => {
      if (process.env.DEBUG) out(`[debug] ${msg}`, ctx ?? "");
    },
    errorWithException: (err, msg, ctx) => {
      const errorMessage =
        msg ?? (err instanceof Error ? err.message : String(err));
      console.error(`[sync] ${errorMessage}`, ctx ?? "");
      if (err instanceof Error && err.stack) {
        console.error(err.stack);
      }
    },
  };
}

const logger = createLogger();

function buildProgram(): Command {
  const program = new Command();

  program
    .name("hexagen")
    .description("HexaGen Monaco — Generate and sync modular monorepos")
    .version(resolveToolchainVersion());

  program
    .command("sync")
    .description("Run the HexaGen sync engine to generate artifacts")
    .option("--dry-run", "Preview changes without writing files")
    .option(
      "--check",
      "CI drift gate: implies --dry-run and exits non-zero iff any change would be made (created/updated/deleted) or the generated ontology files differ from their source. A converged tree exits 0.",
    )
    .option(
      "--json",
      "With --check: print one JSON summary line on stdout (schemaVersion 1); every log line goes to stderr",
    )
    .option(
      "--check-root",
      "With --check: also exit non-zero when a protected root file (turbo.json, tsconfig.base.json, .gitignore, .architecture/invariants/*, …) differs from the generated content. Writes nothing.",
    )
    .option("--force", "Overwrite non-generated files in packages")
    .option(
      "--force-root",
      "Overwrite protected root files (turbo.json, .gitignore)",
    )
    .option("--allow-dirty", "Skip git clean check (for development)")
    .option(
      "--no-preflight",
      "Skip the whole-repo turbo build that real runs perform first. The build is left to the gate (yarn build in CI); use only when something else builds. No effect with --dry-run/--check, which never build.",
    )
    .option(
      "--trust",
      "Run this project's build (turbo) before a real sync. A real run stops unless this or --no-preflight is passed. No effect with --dry-run/--check, which never build.",
    )
    .option(
      "--strict",
      "Abort the sync when the architecture linter reports a violation (or cannot verify)",
    )
    .option(
      "--only <pattern...>",
      "Limit writes to workspace-relative paths/globs (e.g. packages/shared, 'packages/*/tsconfig.json'). Direct targets only — no dependency fan-out; run a full sync for cross-package changes.",
    )
    .option(
      "--report <path>",
      "Migration-report destination, resolved against the workspace root (absolute paths allowed; parent dirs are created). Real runs default to SYNC-MIGRATION-REPORT.md; --dry-run writes no report unless this is set.",
    )
    .action(async (options) => {
      const check = options.check ?? false;
      const json = options.json ?? false;
      if (json && !check) {
        console.error("--json is only supported together with --check.");
        process.exitCode = 2;
        return;
      }
      const checkRoot = options.checkRoot ?? false;
      if (checkRoot && !check) {
        console.error("--check-root is only supported together with --check.");
        process.exitCode = 2;
        return;
      }
      const flags = {
        dryRun: (options.dryRun || options.check) ?? false,
        force: options.force ?? false,
        forceRoot: options.forceRoot ?? false,
        allowDirty: options.allowDirty ?? false,
        strict: options.strict ?? false,
        only: options.only as string[] | undefined,
        report: options.report as string | undefined,
        mode: "self-regen" as const,
        logger: json ? createLogger(true) : logger,
      };

      let summary: SyncRunSummary | undefined;
      let fatalMessage: string | undefined;
      let ontology: OntologyCheck | null = null;

      try {
        const engine = new SyncEngine(flags, {
          noPreflight: options.preflight === false,
          trust: options.trust === true,
        });
        summary = await engine.run();
        if (summary.errors > 0) {
          console.error(
            `Sync incomplete: ${summary.errors} generator failure(s) — see the FAILED row(s) above.`,
          );
          process.exitCode = 1;
        }
        if (check && summary.manifestMissing) {
          console.error(
            "Manifest not found — `--check` cannot verify drift without a manifest at " +
              "`.architecture/manifest.yaml`. Check you are running from inside the intended " +
              "workspace (cwd is resolved first).",
          );
          process.exitCode = 1;
        }
        if (check && summary.totalOps > 0) {
          console.error(
            `Drift detected: ${summary.totalOps} pending change(s) (${summary.created} to create, ${summary.updated} to update, ${summary.deleted} to delete). Run \`hexagen sync --trust\` to converge.`,
          );
          process.exitCode = 1;
        }
        const protectedRoot = summary.protectedRoot ?? [];
        if (check && !summary.manifestMissing && protectedRoot.length > 0) {
          console.error(describeProtectedRoot(protectedRoot, checkRoot));
          if (checkRoot) process.exitCode = 1;
        }
        const workspace = engine.getWorkspace();
        if (check && !summary.manifestMissing) {
          ontology = await checkOntologyOutput(
            workspace.root,
            workspace.manifest,
            flags.only,
          );
          const problem = ontology && describeOntologyCheck(ontology);
          if (problem) {
            console.error(problem);
            process.exitCode = 1;
          }
        } else if (workspace.manifest.ontology !== undefined) {
          flags.logger.info(
            "Ontology output is checked by `hexagen sync --check`, not generated by `hexagen sync`; run `hexagen ontology generate` to write it.",
          );
        }
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Unknown fatal error";
        fatalMessage = message;
        console.error(`Fatal sync error: ${message}`);
        process.exitCode = 1;
      }

      if (json) {
        process.stdout.write(
          JSON.stringify(
            buildSyncCheckJson(summary, fatalMessage, { checkRoot, ontology }),
          ) + "\n",
        );
      }
    });

  const archCommand = program
    .command("arch")
    .description("Manage architecture manifest.yaml");

  archCommand
    .command("list")
    .description("Display manifest.yaml in tabular format")
    .action(async () => {
      await listCommand();
    });

  archCommand
    .command("validate")
    .description(
      "Validate the architecture with hexagen-lint (exit 0 compliant, 1 violations, 2 could not run)",
    )
    .option(
      "--json",
      "Print one JSON result line on stdout (schemaVersion 1); linter logs go to stderr",
    )
    .option(
      "--base-ref <ref>",
      "Also compare the baseline and the architecture rules with this branch, tag or commit hash, and report rules the change loosens",
    )
    .action(async (options: { json?: boolean; baseRef?: string }) => {
      await validateCommand({
        json: options.json ?? false,
        ...(options.baseRef === undefined ? {} : { baseRef: options.baseRef }),
      });
    });

  archCommand.addCommand(portCommander);
  archCommand.addCommand(contextCommander);
  archCommand.addCommand(removeCommander);
  archCommand.addCommand(diffCommander);
  archCommand.addCommand(editCommander);
  archCommand.addCommand(refactorCommander);
  archCommand.addCommand(holesCommander);

  program.addCommand(manifestCommander);
  program.addCommand(adoptCommander);
  program.addCommand(bootstrapCommander);
  program.addCommand(scanCommander);
  program.addCommand(observeCommander);
  program.addCommand(grantCommander);
  program.addCommand(evidenceCommander);
  program.addCommand(sliceCommander);
  program.addCommand(contractCommander);
  program.addCommand(workbookCommander);
  program.addCommand(ontologyCommander);

  const templatesCommand = program
    .command("templates")
    .description("Manage and inspect add-on templates");

  templatesCommand
    .command("list")
    .description("List all available add-on templates")
    .action(async () => {
      await listTemplatesCommand();
    });

  templatesCommand
    .command("info <id>")
    .description("Show detailed information about a template")
    .action(async (id: string) => {
      await templateInfoCommand(id);
    });

  program
    .command("add <ids...>")
    .description("Apply one or more add-on templates to the current project")
    .option("--force", "Re-apply already-installed templates")
    .option(
      "--with-tests",
      "Also emit each template's test scaffolds (skipped by default)",
    )
    .action(
      async (
        ids: string[],
        options: { force?: boolean; withTests?: boolean },
      ) => {
        await addTemplateCommand(ids, {
          force: options.force,
          withTests: options.withTests,
        });
      },
    );

  program
    .command("remove <template>")
    .description("Remove an installed add-on template from the current project")
    .option("--dry-run", "Print what would be removed and change nothing")
    .option("--keep-files", "Remove the registry entry only; delete no file")
    .option(
      "--force",
      "Skip the prompt, remove although other templates require it, and delete files changed since install",
    )
    .action(
      async (
        template: string,
        options: { dryRun?: boolean; keepFiles?: boolean; force?: boolean },
      ) => {
        await removeTemplateCommand(template, {
          dryRun: options.dryRun,
          keepFiles: options.keepFiles,
          force: options.force,
        });
      },
    );

  program
    .command("validate-templates")
    .description(
      "Validate installed templates — check output files, env vars, and conflict files",
    )
    .action(async () => {
      await validateTemplatesCommand();
    });

  // hexagen report [--handoff]
  // 0.11.0 contract — not present on the published 0.9.0 tarball.
  program
    .command("report")
    .description(
      "Write a self-contained HTML/Markdown engagement report (context map, drift, ratchet trend, suppression ledger)",
    )
    .option("--format <html|md|both>", "Output format (default both)", "both")
    .option(
      "--out <dir>",
      "Directory for hexagen-report.html / hexagen-report.md (default: project root)",
    )
    .option(
      "--handoff",
      "Also write hexagen-handoff.zip (report + manifest + layout + baseline + ledger)",
    )
    .option(
      "--handoff-out <path>",
      "Handoff zip path (default: <out>/hexagen-handoff.zip)",
    )
    .action(async (options) => {
      const format = options.format as string;
      if (format !== "html" && format !== "md" && format !== "both") {
        throw new Error("--format must be html, md, or both");
      }
      await runReportCommand({
        format,
        out: options.out as string | undefined,
        handoff: Boolean(options.handoff),
        handoffOut: options.handoffOut as string | undefined,
      });
    });

  return program;
}

const program = buildProgram();

try {
  await program.parseAsync(process.argv);
} catch (err) {
  const message = err instanceof Error ? err.message : "Unknown CLI error";
  console.error(`CLI error: ${message}`);
  process.exitCode = 1;
}
