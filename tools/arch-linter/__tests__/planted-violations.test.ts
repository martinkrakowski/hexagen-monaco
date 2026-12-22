/**
 * Does every rule still catch what it exists to catch?
 *
 * The unit suites test predicates and the ratchet suites test exit codes, on
 * hand-written trees. This suite asks the question a user of a generated
 * project has: the real generator writes a project, the built linter passes it,
 * one violation is planted, and the linter must exit 1 and name that rule and
 * nothing else.
 *
 * The rows live in `support/planted-violations.ts`. The rules they must cover
 * are read from the linter's source, so a rule without a row fails here.
 *
 * ## Checks reached through other entry points
 *
 *  - `hexagen arch validate` and `hexagen sync` spawn this same binary and own
 *    no architecture rule. That a violation makes `arch validate` exit 1 is
 *    pinned in `packages/sync/__tests__/contract/machine-output.contract.test.ts`.
 *  - A manifest or config that does not parse is exit 2, "could not run", and
 *    not a rule. See `cli-config-exit-codes.test.ts`.
 *  - The ESLint config of a generated package has style rules only. The last
 *    test below pins that, so an architecture rule added there needs a planted
 *    case too.
 *  - Declarations under `use_cases`, `entities`, `value_objects` and
 *    `ui.components`, and any convention set to `enforcement: warn`, only warn.
 *    They never fail a run, so there is no exit code to plant against.
 *
 * Runs `dist/cli.js` (turbo wires this package's `test` to its own `build`).
 */
import { afterAll, beforeAll, describe, it } from "vitest";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SyncEngine } from "@hexagen/sync";
import { emittedRuleIds } from "./support/emitted-rule-ids.js";
import {
  GENERATED_MANIFEST,
  PLANTED_VIOLATIONS,
  PROJECT_EDITS,
  PROJECT_FILES,
  type PlantedViolation,
} from "./support/planted-violations.js";

const PACKAGE_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const CLI = path.join(PACKAGE_DIR, "dist", "cli.js");

interface Finding {
  rule: string;
  file: string;
  specifier: string;
  message: string;
}

interface LintRun {
  code: number;
  fresh: Finding[];
  filesScanned: number;
  stderr: string;
}

function lint(root: string): Promise<LintRun> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [CLI, "--root", root, "--json"],
      { cwd: root, timeout: 120_000, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        // Exit 2 prints no JSON line, and a non-numeric code means the process
        // never finished. Neither may pass for "ran and found nothing".
        const code = error ? error.code : 0;
        if (code !== 0 && code !== 1) {
          reject(new Error(`linter could not run (exit ${code})\n${stderr}`));
          return;
        }
        const report = JSON.parse(stdout) as Omit<LintRun, "code" | "stderr">;
        resolve({ ...report, code, stderr });
      },
    );
  });
}

async function writeFiles(
  root: string,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    const target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, text, "utf8");
  }
}

const quiet = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  errorWithException: () => {},
};

/** The generator's external mode: the one a new project is created with. */
async function generateProject(root: string): Promise<void> {
  const engine = new SyncEngine(
    {
      dryRun: false,
      force: true,
      forceRoot: true,
      allowDirty: true,
      strict: false,
      mode: "external",
      logger: quiet,
    },
    // `targetRoot` is not optional here: without it the engine resolves the
    // workspace from cwd and would write into this repository.
    { targetRoot: root, manifest: GENERATED_MANIFEST },
  );
  const summary = await engine.run();
  assert.equal(summary.errors, 0, "the generator reported errors");
  await writeFiles(root, PROJECT_FILES);
  for (const { path: rel, edit } of PROJECT_EDITS) {
    const target = path.join(root, rel);
    const before = await fs.readFile(target, "utf8");
    const after = edit(before);
    assert.notEqual(after, before, `the setup edit did not apply to ${rel}`);
    await fs.writeFile(target, after, "utf8");
  }
}

describe("planted violations — every rule catches its case", () => {
  let workDir = "";
  let cleanProject = "";

  beforeAll(async () => {
    // realpath: on macOS os.tmpdir() is a symlink and ts-morph reports
    // realpaths, so an unresolved root would match no source file.
    workDir = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "hexagen-lint-planted-"),
    );
    cleanProject = path.join(workDir, "clean");
    await fs.mkdir(cleanProject);
    await generateProject(cleanProject);
  }, 120_000);

  afterAll(async () => {
    if (workDir) await fs.rm(workDir, { recursive: true, force: true });
  });

  async function plant(row: PlantedViolation, index: number): Promise<string> {
    const root = path.join(workDir, `row-${index}`);
    await fs.cp(cleanProject, root, { recursive: true });
    await writeFiles(root, row.files ?? {});
    // No `force`: removing a file the generator stopped emitting must fail
    // loudly, because the row would then pass for the wrong reason.
    for (const rel of row.remove ?? []) await fs.rm(path.join(root, rel));
    return root;
  }

  it("has a planted case for every rule the source can report, and no others", () => {
    const emitted = emittedRuleIds(PACKAGE_DIR);
    const planted = [...new Set(PLANTED_VIOLATIONS.map((v) => v.rule))].sort();
    assert.ok(emitted.length > 0, "found no rule ids in the linter's source");
    assert.deepEqual(
      planted,
      emitted,
      "add a row to support/planted-violations.ts for each missing rule",
    );
  }, 120_000);

  it("passes the generated project before anything is planted", async () => {
    const run = await lint(cleanProject);
    assert.deepEqual(run.fresh, []);
    assert.equal(run.code, 0, run.stderr);
    assert.ok(run.filesScanned > 0, "the clean run scanned no files");
  }, 120_000);

  for (const [index, row] of PLANTED_VIOLATIONS.entries()) {
    it(`${row.rule}: ${row.title}`, async () => {
      const run = await lint(await plant(row, index));
      assert.deepEqual(
        run.fresh.map(({ rule, file, specifier }) => ({
          rule,
          file,
          specifier,
        })),
        [{ rule: row.rule, file: row.file, specifier: row.specifier }],
        run.stderr,
      );
      assert.equal(run.code, 1, run.stderr);
      assert.match(run.fresh[0].message, /\n\s+Allowed: \S.*\n\s+Fix: \S/);
    }, 120_000);
  }

  it("the generated ESLint config holds style rules only", async () => {
    const config = await fs.readFile(
      path.join(cleanProject, "packages/billing/eslint.config.js"),
      "utf8",
    );
    const rules = [...config.matchAll(/^\s*'([^']+)': \[?'/gm)].map(
      ([, id]) => id,
    );
    assert.deepEqual(rules.sort(), [
      "@typescript-eslint/no-empty-object-type",
      "@typescript-eslint/no-explicit-any",
      "@typescript-eslint/no-unused-vars",
    ]);
  });
});
