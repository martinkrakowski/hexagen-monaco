/**
 * The agent guide shipped by the `agents-md` template tells a coding agent
 * which commands to run and what their exit codes mean. A command that does not
 * exist in a generated project, or that no longer behaves as described, sends
 * every such agent wrong. So this suite reads the commands out of the guide and
 * runs them where an agent runs them: in a project whose root package.json was
 * written by `hexagen sync`, against the BUILT artifacts.
 *
 * It lives in this package, not beside the template, because the generated
 * scripts and the CLI are here.
 */
import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, describe, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  type ContractFixture,
  type RunResult,
  EXIT_ZERO_STUB,
  REPO_ROOT,
  assertBuiltArtifactsPresent,
  cleanupFixture,
  createPublishedLayoutFixture,
  describeResult,
  runHexagen,
  runLint,
  runProcess,
  writeBinStub,
} from "../helpers/published-layout.js";

const GUIDE_DIR = path.join(
  REPO_ROOT,
  "packages/template-engine/templates/agents-md/files",
);

const MANIFEST = `system: acme-app
scope: acme
architecture: modular-monolith
generator:
  sync:
    layers:
      domain:
        folder: src/domain
      application:
        folder: src/application
      infrastructure:
        folder: src/infrastructure
bounded_contexts:
  - name: shared
    type: shared-kernel
    description: Shared primitives
    layers:
      domain: {}
  - name: billing
    type: core
    description: Billing context
    layers:
      domain:
        entities:
          - Invoice
`;

const ENTITIES = "packages/billing/src/domain/entities";
const BARREL = `${ENTITIES}/index.ts`;

/** Every `yarn …` / `hexagen …` command in a code span, `&&` chains split. */
function commandsIn(markdown: string): string[] {
  const commands: string[] = [];
  for (const [, span] of markdown.matchAll(/`([^`\n]+)`/g)) {
    for (const part of (span as string).split("&&")) {
      const command = part.trim();
      if (/^(yarn|hexagen|hexagen-lint) \S/.test(command)) {
        commands.push(command);
      }
    }
  }
  return commands;
}

async function guideCommands(): Promise<string[]> {
  const files = ["AGENTS.md"];
  for (const name of await fs.readdir(path.join(GUIDE_DIR, ".agents"))) {
    files.push(path.join(".agents", name));
  }
  const commands: string[] = [];
  for (const file of files) {
    commands.push(
      ...commandsIn(await fs.readFile(path.join(GUIDE_DIR, file), "utf8")),
    );
  }
  return [...new Set(commands)].sort();
}

/**
 * What `yarn <name> …` runs in the generated project: the script of that name
 * from its root package.json, or a bin of a package it depends on.
 */
async function resolveCommand(
  fix: ContractFixture,
  command: string,
): Promise<string[]> {
  const words = command.split(/\s+/);
  if (words[0] === "yarn") words.shift();
  const pkg = JSON.parse(
    await fs.readFile(path.join(fix.root, "package.json"), "utf8"),
  ) as {
    scripts: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  const name = words[0] as string;
  const script = pkg.scripts[name];
  if (script !== undefined) return [...script.split(/\s+/), ...words.slice(1)];
  const owner = {
    hexagen: "@hexagen-monaco/sync",
    "hexagen-lint": "@hexagen-monaco/arch-linter",
  }[name];
  assert.ok(
    owner !== undefined && pkg.devDependencies[owner] !== undefined,
    `the guide names \`${command}\`, but a generated project has no script or bin '${name}'`,
  );
  return words;
}

async function runGuide(
  fix: ContractFixture,
  command: string,
): Promise<RunResult> {
  const [bin, ...args] = await resolveCommand(fix, command);
  if (bin === "hexagen") return runHexagen(fix, args);
  if (bin === "hexagen-lint") return runLint(fix, args);
  assert.fail(
    `\`${command}\` runs ${bin}, which this fixture does not install`,
  );
}

async function git(fix: ContractFixture, ...args: string[]): Promise<void> {
  const r = await runProcess("git", args, fix.root);
  assert.equal(r.code, 0, describeResult(r));
}

/** A generated, converged and committed project. */
async function generateProject(): Promise<ContractFixture> {
  const fix = await createPublishedLayoutFixture(
    MANIFEST,
    "hexagen-agent-guide-",
  );
  // `hexagen sync` builds first through `npx turbo`; keep that offline.
  await writeBinStub(
    path.join(fix.root, "node_modules", ".bin"),
    "turbo",
    EXIT_ZERO_STUB,
  );
  await git(fix, "init", "-q");
  await write(fix, ".gitignore", "node_modules/\n");
  await write(fix, `${ENTITIES}/Invoice.ts`, "export class Invoice {}\n");
  // --force-root replaces the helper's stand-in package.json with the
  // generated one, which is the file under test.
  const sync = await runHexagen(fix, [
    "sync",
    "--allow-dirty",
    "--force-root",
    "--trust",
  ]);
  assert.equal(sync.code, 0, describeResult(sync));
  await git(fix, "add", "-A");
  const identity = ["-c", "user.email=t@test.invalid", "-c", "user.name=Test"];
  await git(fix, ...identity, "commit", "-q", "-m", "generated");
  return fix;
}

async function write(
  fix: ContractFixture,
  file: string,
  content: string,
): Promise<void> {
  const target = path.join(fix.root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content, "utf8");
}

const violate = (fix: ContractFixture): Promise<void> =>
  write(
    fix,
    `${ENTITIES}/Invoice.ts`,
    'import fs from "node:fs";\nexport const Invoice = fs;\n',
  );

async function expectExit(
  fix: ContractFixture,
  command: string,
  code: number,
): Promise<RunResult> {
  const r = await runGuide(fix, command);
  assert.equal(r.code, code, `${command}\n${describeResult(r)}`);
  return r;
}

describe("agents-md guide: its commands, in a generated project", () => {
  let fix: ContractFixture;

  beforeAll(async () => {
    await assertBuiltArtifactsPresent();
    fix = await generateProject();
  });
  // Back to the converged commit. node_modules is ignored, so it stays.
  afterEach(async () => {
    await git(fix, "add", "-A");
    await git(fix, "reset", "-q", "--hard");
  });
  afterAll(async () => {
    if (fix) await cleanupFixture(fix.root);
  });

  it("names only commands that exist, and each passes on a converged tree", async () => {
    const commands = await guideCommands();
    // The scan must have found the two verdict commands, or it proves nothing.
    for (const verdict of ["yarn lint:arch", "yarn sync:check --allow-dirty"]) {
      assert.ok(commands.includes(verdict), `the guide must name ${verdict}`);
    }
    for (const command of commands) {
      const [bin] = await resolveCommand(fix, command);
      // build / typecheck / lint / test are turbo tasks: existing is enough.
      // sync:dry and plain sync refuse the tree that an earlier command left
      // uncommitted (the migration report), so every command starts clean.
      if (bin === "turbo") continue;
      await expectExit(fix, command, 0);
      await git(fix, "clean", "-fdq");
    }
  });

  it("lint:arch exits 1 on a finding and 2 when it could not run", async () => {
    await violate(fix);
    await expectExit(fix, "yarn lint:arch", 1);
    await write(fix, ".architecture/manifest.yaml", "bounded_contexts: 1\n");
    await expectExit(fix, "yarn lint:arch", 2);
  });

  it("the quick looks can exit 0 over a finding, as the guide warns", async () => {
    await violate(fix);
    // --staged looks at staged files only: silent now, a finding once staged.
    await expectExit(fix, "yarn hexagen-lint --staged", 0);
    await git(fix, "add", "-A");
    await expectExit(fix, "yarn hexagen-lint --staged", 1);
    const sync = await expectExit(
      fix,
      "yarn sync --allow-dirty --no-preflight",
      0,
    );
    assert.match(sync.stderr, /Architectural Integrity Check Failed/);
  });

  it("drift: sync:check exits 1, sync:dry exits 0, and sync completes the barrel", async () => {
    const oldBarrel = await fs.readFile(path.join(fix.root, BARREL), "utf8");
    assert.ok(oldBarrel.startsWith("// @generated by @hexagen/sync"));
    // The state after a merge that kept one side's barrel whole.
    await write(fix, `${ENTITIES}/Refund.ts`, "export class Refund {}\n");

    // Without the flag the check refuses an uncommitted tree: also exit 1,
    // which is why the guide sends the reader to `status`.
    const refused = await expectExit(fix, "yarn sync:check --json", 1);
    assert.equal(JSON.parse(refused.stdout).status, "could-not-run");
    const drift = await expectExit(
      fix,
      "yarn sync:check --allow-dirty --json",
      1,
    );
    assert.equal(JSON.parse(drift.stdout).status, "drift");
    await expectExit(fix, "yarn sync:dry --allow-dirty", 0);

    await expectExit(fix, "yarn sync --allow-dirty --no-preflight", 0);
    const barrel = await fs.readFile(path.join(fix.root, BARREL), "utf8");
    assert.match(barrel, /"\.\/Invoice\.js"/);
    assert.match(barrel, /"\.\/Refund\.js"/);
    await expectExit(fix, "yarn sync:check --allow-dirty", 0);
  });
});
