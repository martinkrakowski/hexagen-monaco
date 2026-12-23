/**
 * The logic of `scripts/check-typecheck-test-coverage.mjs`.
 *
 * `turbo run typecheck:test` skips a workspace with no such script and still
 * reports success, and a `tsc` run whose config leaves the tests out reports
 * success while checking nothing. Both are checked here.
 *
 * No shebang on purpose: this module is imported by tests.
 */
import { readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import ts from "typescript";

import {
  CheckCannotRun,
  discoverWorkspaces,
  readConfigText,
} from "./workspaces.mjs";

/** "No inputs were found": the config is sound but covers no file. */
const NO_INPUTS_FOUND = 18003;

const SKIPPED_DIRS = new Set(["node_modules", "dist", ".next", ".turbo"]);

/**
 * The `*.test.ts(x)` files of a workspace. A workspace whose `__tests__`
 * folders hold TypeScript but no such file is judged on those files instead;
 * beside real tests, the other files there are helpers or fixtures.
 */
function testFiles(dir) {
  const tests = [];
  const underTestsDir = [];
  const walk = (current, inTestsDir) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        // A workspace's `templates/` holds the sources of generated projects.
        const isTemplates = current === dir && entry.name === "templates";
        if (!SKIPPED_DIRS.has(entry.name) && !isTemplates) {
          walk(path, inTestsDir || entry.name === "__tests__");
        }
      } else if (/\.test\.tsx?$/.test(entry.name)) {
        tests.push(resolve(path));
      } else if (inTestsDir && /\.tsx?$/.test(entry.name)) {
        underTestsDir.push(resolve(path));
      }
    }
  };
  walk(dir, false);
  return tests.length > 0 ? tests : underTestsDir;
}

/**
 * The config one `tsc` command checks, or null when its arguments are not
 * understood. Only `--noEmit` and `-p`/`--project <file>` are: another flag
 * can change what is checked, or whether anything is. Like `tsc`, this ignores
 * the case of flag names.
 */
function configOf(args) {
  let config = "tsconfig.json";
  for (let i = 0; i < args.length; i++) {
    const flag = args[i].toLowerCase();
    if (flag === "--noemit") continue;
    if ((flag !== "-p" && flag !== "--project") || !args[i + 1]) return null;
    config = args[++i];
  }
  return config;
}

/**
 * The config files the script's `tsc` commands check, or null when the script
 * is not one whose failure fails the task. Only `&&` chains of `tsc` commands
 * are accepted: `||`, `;` and pipes can all swallow a failing `tsc`, and
 * another command (`exit 0`) can end the script before `tsc` runs.
 */
function checkedConfigs(script) {
  if (
    typeof script !== "string" ||
    /\|\||;|\||(^|[^&])&([^&]|$)/.test(script)
  ) {
    return null;
  }
  const configs = [];
  for (const command of script.split("&&")) {
    const words = command.trim().split(/\s+/);
    if (words[0] === "yarn") words.shift();
    if (words[0] === "run") words.shift();
    if (words[0] === "-T") words.shift();
    if (words[0] !== "tsc") return null;
    const config = configOf(words.slice(1));
    if (!config) return null;
    configs.push(config);
  }
  return configs;
}

/**
 * What `tsc -p <config>` would check, by TypeScript's own reading. Throws
 * `CheckCannotRun` when the config, or one it extends, cannot be read, is too
 * large or is not valid.
 */
function parseConfig(dir, config) {
  // TypeScript asserts forward slashes when it reports a syntax error.
  const path = resolve(dir, config).split(sep).join("/");
  const refuse = (diagnostic) => {
    throw new CheckCannotRun(
      `${path}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`,
    );
  };
  const parsed = ts.getParsedCommandLineOfConfigFile(
    path,
    {},
    {
      ...ts.sys,
      // TypeScript turns what this throws into a diagnostic, refused below.
      readFile: readConfigText,
      onUnRecoverableConfigFileDiagnostic: refuse,
    },
  );
  const problem = parsed.errors.find(({ code }) => code !== NO_INPUTS_FOUND);
  if (problem) refuse(problem);
  return {
    files: parsed.fileNames.map((file) => resolve(file)),
    noCheck: parsed.options.noCheck === true,
  };
}

/** Why a workspace's tests are not type-checked, or null when they are. */
function problemWith({ dir, manifest }, tests) {
  const configs = checkedConfigs(manifest.scripts?.["typecheck:test"]);
  if (!configs) return "no `typecheck:test` script that runs tsc";
  const parsed = configs.map((config) => ({
    config,
    ...parseConfig(dir, config),
  }));
  const unchecked = parsed.find(({ noCheck }) => noCheck);
  if (unchecked) return `${unchecked.config} sets \`noCheck\``;
  const included = new Set(parsed.flatMap(({ files }) => files));
  const left = tests.filter((file) => !included.has(file));
  if (left.length === 0) return null;
  return `${configs.join(", ")} leaves out ${left.length} of ${tests.length} test files, e.g. ${left[0]}`;
}

/** Runs the check. `code`: 0 compliant · 1 drift · 2 the check could not run. */
export function checkTypecheckTestCoverage(root, exceptions = []) {
  try {
    return coverage(discoverWorkspaces(root), exceptions);
  } catch (error) {
    if (!(error instanceof CheckCannotRun)) throw error;
    return { code: 2, lines: [`❌ ${error.message}`] };
  }
}

function coverage(workspaces, exceptions) {
  const covered = [];
  const uncovered = new Map();
  for (const workspace of workspaces) {
    const tests = testFiles(workspace.dir);
    if (tests.length === 0) continue;
    const problem = problemWith(workspace, tests);
    if (problem) uncovered.set(workspace.name, problem);
    else covered.push(workspace.name);
  }

  const total = covered.length + uncovered.size;
  const lines = [
    `Test type-check coverage: ${covered.length}/${total} workspaces with tests.`,
  ];
  const unexpected = [...uncovered.keys()]
    .filter((name) => !exceptions.includes(name))
    .sort();
  const stale = exceptions.filter((name) => !uncovered.has(name)).sort();

  for (const name of unexpected) {
    lines.push(`❌ ${name}: ${uncovered.get(name)}`);
  }
  for (const name of stale) {
    lines.push(
      `❌ ${name} is on the exception list but needs no exception — remove it.`,
    );
  }
  const code = unexpected.length > 0 || stale.length > 0 ? 1 : 0;
  if (code === 0) lines.push("✅ Every workspace's tests are type-checked.");
  return { code, lines };
}
