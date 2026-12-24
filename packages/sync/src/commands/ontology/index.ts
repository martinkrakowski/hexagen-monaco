/* eslint-disable no-console */
import { Command } from "commander";
import {
  runOntologyGenerate,
  type OntologyFileAction,
  type OntologyGenerateOptions,
  type OntologyGenerateOutcome,
} from "./generate.js";
import { runOntologyPush, type OntologyPushOptions } from "./push.js";

const DONE: Record<OntologyFileAction, string> = {
  create: "created",
  update: "updated",
  unchanged: "unchanged",
};
const PLANNED: Record<OntologyFileAction, string> = {
  create: "would create",
  update: "would update",
  unchanged: "unchanged",
};

const APPLY_POLICIES =
  "Run rls.sql after every push or migration, before the application uses the database.";

/** The lines to print: `out` for stdout, `err` for stderr. */
export function renderOntologyGenerate(
  outcome: OntologyGenerateOutcome,
  dryRun: boolean,
): { out: string[]; err: string[] } {
  const verbs = dryRun ? PLANNED : DONE;
  const out = outcome.files.map((file) => `${verbs[file.action]} ${file.path}`);
  if (outcome.exitCode === 0 && !dryRun) out.push(APPLY_POLICIES);
  const err = outcome.refused.map(
    (file) => `refused ${file.path}: ${file.reason}`,
  );
  if (outcome.refused.length > 0) err.push("Nothing was written.");
  if (outcome.reason !== null) {
    err.push(`Ontology not generated: ${outcome.reason}`);
  }
  return { out, err };
}

const generateCommander = new Command("generate")
  .description(
    "Write the files generated from the manifest's ontology into ontology.out_dir (exit 0 done, 1 an existing file was refused, 2 could not run)",
  )
  .option("--dry-run", "List what would be written and write nothing")
  .option(
    "--force",
    "Also replace files that do not carry the generated comment",
  )
  .option("--root <dir>", "Where to look for the project (defaults to cwd)")
  // Commander exits 1 for its own usage errors, which would read as a refusal.
  .exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : 2))
  .action(async (options: OntologyGenerateOptions) => {
    const outcome = await runOntologyGenerate(options);
    const { out, err } = renderOntologyGenerate(
      outcome,
      options.dryRun === true,
    );
    for (const line of out) console.log(line);
    for (const line of err) console.error(line);
    process.exitCode = outcome.exitCode;
  });

const pushCommander = new Command("push")
  .description(
    "Apply the generated schema and policies to a database in one transaction; prints the plan unless --apply (exit 0 done, 1 refused or rolled back, 2 could not start or connect)",
  )
  .option(
    "--url-env <name>",
    "Variable that holds the database address",
    "DATABASE_URL",
  )
  .option("--apply", "Run the plan; without it nothing changes")
  .option("--root <dir>", "Where to look for the project (defaults to cwd)")
  // Commander's own errors repeat the argument, which may be an address.
  .configureOutput({
    outputError: (_text, write) =>
      write(
        "error: wrong arguments; see --help. The database address is read from the environment, never from an argument.\n",
      ),
  })
  .exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : 2))
  .action(async (options: OntologyPushOptions) => {
    const outcome = await runOntologyPush(options);
    for (const line of outcome.out) console.log(line);
    for (const line of outcome.err) console.error(line);
    process.exitCode = outcome.exitCode;
  });

export const ontologyCommander = new Command("ontology")
  .description("Compile the domain ontology named by the manifest")
  .addCommand(generateCommander)
  .addCommand(pushCommander);
