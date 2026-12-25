// `hexagen ontology push`: apply the generated schema and the row-level
// policies to a database in one transaction, check the result, and commit only
// when the check finds nothing. Without `apply` it prints the plan inside a
// read-only transaction. The database address comes from the environment and
// is never printed, nor is any text a driver or server returns with an error.

import { parseOntologyYaml } from "./config.js";
import { openOntologyWorkspace, runOntologyGenerate } from "./generate.js";
import {
  PushRefusal,
  evaluateGenerated,
  loadProject,
  type PushClient,
  type PushProject,
} from "./push-project.js";
import { checkPlan, type CheckedPlan } from "./push-statements.js";

export type { PushClient, PushProject } from "./push-project.js";

export interface OntologyPushOptions {
  root?: string;
  /** Name of the variable that holds the database address. */
  urlEnv?: string;
  apply?: boolean;
  /** Allows the project schema to be loaded. */
  trust?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
}

export interface OntologyPushOutcome {
  /** 0 done (or planned), 1 refused or rolled back, 2 could not start. */
  exitCode: 0 | 1 | 2;
  out: string[];
  err: string[];
}

export type LoadProject = (
  from: string,
  schema: string,
  tables: readonly string[],
) => PushProject;

const LOCKS = [
  "Locks until the commit: every table of the schema is locked ACCESS EXCLUSIVE",
  "for its policies. Adding a link to an existing table rewrites it under that",
  "lock and takes SHARE ROW EXCLUSIVE on the target. A lock not granted within",
  "5 seconds ends the run.",
];

const QUESTION =
  "refused: the plan needs an answer about a rename, about existing rows, or about an enum type of your own in public, and this command answers none. Nothing was changed. Rename it yourself (ALTER ... RENAME), or move your own type to another schema, then run this again. For a renamed entity no short route is known. See the README.";

const newColumn = (names: string) =>
  `For a new column, ${names}: add it without NOT NULL, fill it, run this again.`;

/** What to do about a refused plan, naming the new columns it truncates for. */
function advice(statements: readonly string[]): string {
  const truncated = new Set(
    statements.flatMap((s) => /^truncate table "(\w+)"/.exec(s)?.[1] ?? []),
  );
  const columns = statements.flatMap((statement) => {
    const [, table, column] =
      /^ALTER TABLE "(\w+)" ADD COLUMN "(\w+)" .* NOT NULL/.exec(statement) ??
      [];
    return table && truncated.has(table) ? [`${table}.${column}`] : [];
  });
  return [
    "Nothing was changed. Never run a TRUNCATE from this list. A DROP or a change of a column's type can lose data: run it yourself only if you mean it.",
    ...(columns.length > 0 ? [newColumn(columns.join(", "))] : []),
    "See the README.",
  ].join(" ");
}

/** A column that has to be NOT NULL, as a statement of the plan names it. */
const REQUIRED =
  /^ALTER TABLE "(\w+)" (?:ALTER COLUMN "(\w+)" SET NOT NULL;|ADD COLUMN "(\w+)" .* NOT NULL;)/;

/** Only the code and object names of an error: its text may hold row values. */
function codeOf(error: unknown): string {
  let found = (error ?? {}) as Record<string, unknown>;
  // A library may wrap the error that carries the code.
  if (found.code === undefined && typeof found.cause === "object") {
    found = (found.cause ?? {}) as Record<string, unknown>;
  }
  const { code, table, constraint } = found;
  const parts = [code, table, constraint].filter(
    (part) => typeof part === "string" && /^[A-Za-z0-9_]{1,63}$/.test(part),
  );
  return parts.length > 0 ? parts.join(" ") : "no code";
}

interface Run {
  readonly client: PushClient;
  readonly project: PushProject;
  readonly apply: boolean;
  readonly check: (
    plan: Awaited<ReturnType<PushProject["plan"]>>,
  ) => CheckedPlan;
  readonly tables: readonly string[];
  readonly policies: readonly string[];
  readonly verify: (
    query: (sql: string) => Promise<unknown[]>,
  ) => Promise<void>;
  readonly out: string[];
}

/** Everything between BEGIN and the end of the transaction; throws to undo it. */
async function transact(run: Run): Promise<void> {
  const { client, out } = run;
  const query = async (sql: string, step: string) => {
    try {
      return await client.query(sql);
    } catch (error) {
      throw new PushRefusal(`${step} failed (${codeOf(error)})`);
    }
  };
  // Both plans are read under the same settings.
  const begin = async (sql: string) => {
    await query(sql, "starting");
    // The list of allowed statements reads quotes the way this setting does.
    await query("SET LOCAL standard_conforming_strings = on", "starting");
    await query("SET LOCAL lock_timeout = '5s'", "starting");
    await query("SET LOCAL statement_timeout = '5min'", "starting");
    await query("SET LOCAL search_path = public", "starting");
  };
  const plan = async (): Promise<CheckedPlan> => {
    let checked: CheckedPlan;
    let statements: readonly string[] = [];
    try {
      const found = await run.project.plan(client);
      statements = found.statementsToExecute;
      checked = run.check(found);
    } catch (error) {
      if (error instanceof PushRefusal) throw error;
      if (String((error as Error)?.message).includes("require a TTY")) {
        throw new PushRefusal(QUESTION);
      }
      throw new PushRefusal(`planning failed (${codeOf(error)})`);
    }
    if (checked.refused.length > 0) {
      throw new PushRefusal(
        [
          "refused: the plan holds what this command does not run:",
          ...checked.refused.map((statement) => `  ${statement.trim()}`),
          advice(statements),
        ].join("\n"),
      );
    }
    return checked;
  };

  // First in a transaction that cannot write: a refusal takes no lock.
  await begin("BEGIN READ ONLY");
  const planned = await plan();
  await query("ROLLBACK", "ending the planning");
  if (run.apply) {
    // Whatever the default: each statement sees what others have committed.
    await begin("BEGIN ISOLATION LEVEL READ COMMITTED");
    const lock = await query(
      "SELECT pg_try_advisory_xact_lock(hashtextextended('hexagen:ontology-push', 0)) AS held",
      "taking the lock",
    );
    if ((lock.rows[0] as { held?: unknown } | undefined)?.held !== true) {
      throw new PushRefusal("another run of this command holds the lock");
    }
    const again = await plan();
    if (JSON.stringify(again.ordered) !== JSON.stringify(planned.ordered)) {
      throw new PushRefusal(
        "the database changed while this command was planning; run it again",
      );
    }
  }
  out.push(
    `Plan: ${planned.ordered.length} schema statements, then ${run.policies.length} policy statements.`,
    ...planned.ordered.map((statement) => statement.trim()),
    ...LOCKS,
  );
  if (!run.apply) {
    out.push("Nothing was changed. Add --apply to run this.");
    return;
  }

  // The owner of a table is held by its forced policies, also while a new key
  // is checked: without FORCE the check reads every row. The policy statements
  // set it again, and nothing of this is visible before the commit.
  for (const table of run.tables) {
    await query(
      `ALTER TABLE IF EXISTS "${table}" NO FORCE ROW LEVEL SECURITY`,
      "preparing",
    );
  }
  for (const [i, statement] of planned.ordered.entries()) {
    const step = `statement ${i + 1}, "${statement.split("\n")[0]}",`;
    try {
      await client.query(statement);
    } catch (error) {
      const [, table, set, added] = REQUIRED.exec(statement) ?? [];
      if ((error as { code?: unknown }).code === "23502" && table) {
        const column = set ?? added;
        throw new PushRefusal(
          `refused: rows of ${table} have no value in ${column}; this command fills in nothing. ${newColumn(`${table}.${column}`)} Fill it as a role that sees every row.`,
        );
      }
      throw new PushRefusal(`${step} failed (${codeOf(error)})`);
    }
  }
  // pg_catalog first, so that the conditions mean its functions.
  await query("SET LOCAL search_path = pg_catalog, public", "policies");
  for (const statement of run.policies) {
    await query(statement, `"${statement.split(" USING ")[0]}"`);
  }
  await query("SET LOCAL search_path = public", "policies");
  // The check changes settings of the transaction; the savepoint undoes them.
  await query("SAVEPOINT checked", "checking");
  try {
    await run.verify(async (sql) => (await client.query(sql)).rows);
  } catch (error) {
    const findings = (error as { findings?: unknown }).findings;
    if (!Array.isArray(findings)) {
      throw new PushRefusal(`checking failed (${codeOf(error)})`);
    }
    throw new PushRefusal(
      [
        "the database would not be ready:",
        ...findings.map((f) => `  ${f}`),
      ].join("\n"),
    );
  }
  await query("ROLLBACK TO SAVEPOINT checked", "checking");
  let answer: string | undefined;
  try {
    answer = (await client.query("COMMIT")).command;
  } catch (error) {
    throw new PushRefusal(
      `COMMIT failed (${codeOf(error)}); run again without --apply to see what the database holds`,
    );
  }
  // A transaction that an error has ended answers COMMIT with ROLLBACK.
  if (answer !== "COMMIT") {
    throw new PushRefusal("COMMIT did not commit; nothing was applied");
  }
  out.push("Applied and checked.");
}

/** Never throws. */
export async function runOntologyPush(
  options: OntologyPushOptions = {},
  load: LoadProject = loadProject,
): Promise<OntologyPushOutcome> {
  const out: string[] = [];
  const stop = (exitCode: 1 | 2, message: string): OntologyPushOutcome => ({
    exitCode,
    out,
    err: message.split("\n"),
  });
  try {
    const variable = options.urlEnv ?? "DATABASE_URL";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) {
      return stop(2, "--url-env takes the name of a variable, not its value");
    }
    const url = (options.env ?? process.env)[variable];
    if (!url) return stop(2, `${variable} is not set`);

    const generated = await runOntologyGenerate({
      root: options.root,
      dryRun: true,
    });
    if (
      generated.exitCode !== 0 ||
      generated.files.some((file) => file.action !== "unchanged")
    ) {
      return stop(
        2,
        generated.reason ??
          "the generated files are not what the source generates now; run hexagen ontology generate",
      );
    }
    const opened = await openOntologyWorkspace(options.root);
    if ("reason" in opened) return stop(2, opened.reason);
    const { workspace } = opened;
    const compiler = await import("./compiler.js");
    const planned = await compiler.planOntologyPush(
      workspace.sourcePath,
      workspace.knownBoundedContexts,
      parseOntologyYaml,
    );
    if (!planned.success) return stop(2, planned.error.message);
    const { schema, verify, tables, policies } = planned.value;

    const names = [...tables.keys()];
    if (options.trust !== true) {
      return stop(
        2,
        "the project schema is loaded only when --trust is set; pass --trust to run ontology push",
      );
    }
    const project = load(workspace.outDirPath, schema, names);
    const check = evaluateGenerated(verify, () => undefined) as {
      assertDatabaseReady(
        query: (sql: string) => Promise<unknown[]>,
        options: { allowRoleThatBypassesRowSecurity: boolean },
      ): Promise<void>;
    };
    const enums = [...schema.matchAll(/pgEnum\("(\w+)"/g)].map((m) => m[1]!);

    let client: PushClient;
    try {
      client = await project.connect(url);
    } catch (error) {
      return stop(2, `could not connect to the database (${codeOf(error)})`);
    }
    try {
      await transact({
        client,
        project,
        apply: options.apply === true,
        check: (plan) => checkPlan(plan, { policies: tables, enums }),
        tables: names,
        policies,
        // The runner may connect as a role no policy holds; the application may not.
        verify: (query) =>
          check.assertDatabaseReady(query, {
            allowRoleThatBypassesRowSecurity: true,
          }),
        out,
      });
      return { exitCode: 0, out, err: [] };
    } catch (error) {
      // Ending the connection would undo it too; this says so sooner.
      await client.query("ROLLBACK").catch(() => {});
      return stop(
        1,
        error instanceof PushRefusal
          ? error.message
          : `the run failed (${codeOf(error)})`,
      );
    } finally {
      await client.end().catch(() => {});
    }
  } catch (error) {
    // Messages from here on come from loading, not from the database.
    return stop(
      2,
      error instanceof PushRefusal
        ? error.message
        : `could not run (${codeOf(error)})`,
    );
  }
}
