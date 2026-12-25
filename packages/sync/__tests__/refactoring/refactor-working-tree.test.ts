/**
 * The rename commands against real git repositories: what they refuse, what
 * they restore, what they commit and what they record.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  valid: true,
  duringValidation: undefined as undefined | (() => void),
  cliOptions: [] as Array<{ autoCommit?: boolean; trust?: boolean }>,
}));

vi.mock("../../src/refactoring/validation-suite.js", () => ({
  validate: async () => {
    state.duringValidation?.();
    return { valid: state.valid, errors: state.valid ? [] : ["typecheck"] };
  },
}));
vi.mock("../../src/commands/arch/refactor-shared.js", () => ({
  runRefactoring: async (_request: unknown, options: object) => {
    state.cliOptions.push(options);
  },
}));

import { SafeRefactoringOrchestrator } from "../../src/refactoring/safe-refactoring-orchestrator.js";
import { registerRenameEntityCommand } from "../../src/commands/arch/refactor-rename-entity.js";
import { registerRenamePortCommand } from "../../src/commands/arch/refactor-rename-port.js";
import { registerRenameUseCaseCommand } from "../../src/commands/arch/refactor-rename-use-case.js";

const SRC = "packages/demo/src";
const PORT = `${SRC}/old-thing-port.ts`;
const USER = `${SRC}/user.ts`;
const RENAMED = `${SRC}/new-thing-port.ts`;
const BARREL = `${SRC}/index.ts`;

let root: string;

const at = (file: string) => path.join(root, file);
const read = (file: string) => fs.readFileSync(at(file), "utf8");
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(at(file)), { recursive: true });
  fs.writeFileSync(at(file), text);
};
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" });
const status = () => git("status", "--porcelain", "--untracked-files=all");
const commits = () => git("rev-list", "--count", "HEAD").trim();

function run(overrides: { autoCommit?: boolean; commitMessage?: string } = {}) {
  return new SafeRefactoringOrchestrator(
    root,
    {} as never,
  ).executeWithValidation(
    { type: "rename-port", target: "OldThingPort", newName: "NewThingPort" },
    { ...SafeRefactoringOrchestrator.getDefaultConfig(), ...overrides },
  );
}

async function failure(overrides = {}): Promise<string> {
  const result = await run(overrides);
  assert.equal(result.success, false, "expected the refactoring to fail");
  return result.success ? "" : result.error.message;
}

const diffPathIn = (message: string) => {
  const found = /rolled back: (.+\.diff)/.exec(message);
  assert.ok(found, message);
  return found[1];
};

beforeEach(() => {
  state.valid = true;
  state.duringValidation = undefined;
  state.cliOptions = [];
  root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "refactor-")),
  );
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  write(PORT, "export interface OldThingPort {\n  run(): void;\n}\n");
  write(
    USER,
    'import type { OldThingPort } from "./old-thing-port";\nexport const use = (p: OldThingPort) => p.run();\n',
  );
  write("notes.md", "notes\n");
  git("add", "-A");
  git("commit", "-qm", "initial");
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("uncommitted changes", () => {
  for (const [name, file] of [
    ["a modified file", "notes.md"],
    ["an untracked file", "scratch.txt"],
  ]) {
    it(`refuses with ${name} and changes nothing`, async () => {
      write(file, "unsaved\n");
      const before = status();
      const message = await failure();
      assert.match(message, /uncommitted changes/);
      assert.ok(message.includes(file), message);
      assert.equal(status(), before);
      assert.equal(read(file), "unsaved\n");
      assert.ok(fs.existsSync(at(PORT)));
    });
  }
});

describe("a failed run", () => {
  it("restores only the files the rename wrote", async () => {
    state.valid = false;
    state.duringValidation = () => {
      write("notes.md", "edited meanwhile\n");
      write("stray.txt", "made meanwhile\n");
    };
    const port = read(PORT);
    const user = read(USER);

    const message = await failure();

    assert.equal(read(PORT), port);
    assert.equal(read(USER), user);
    assert.equal(fs.existsSync(at(RENAMED)), false);
    assert.equal(read("notes.md"), "edited meanwhile\n");
    assert.equal(read("stray.txt"), "made meanwhile\n");
    assert.equal(git("branch", "--list", "refactor-backup-*"), "");

    const diff = fs.readFileSync(diffPathIn(message), "utf8");
    assert.match(diff, /NewThingPort/);
    assert.doesNotMatch(diff, /notes\.md|stray\.txt|meanwhile/);
    assert.doesNotMatch(status(), /\.hexagen/);
  });

  it("does not count a failed rename step as success", async () => {
    write(RENAMED, "export const keep = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "taken name");
    const user = read(USER);

    const message = await failure();

    assert.match(message, /Rename failed/);
    assert.equal(read(RENAMED), "export const keep = 1;\n");
    assert.equal(read(USER), user);
    assert.match(read(PORT), /interface OldThingPort/);
    assert.equal(status(), "");
  });

  it("reports a failed commit as a failure and keeps the rename", async () => {
    write(".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n");
    fs.chmodSync(at(".git/hooks/pre-commit"), 0o755);

    const message = await failure({ autoCommit: true });

    assert.match(message, /NOT committed/);
    assert.equal(commits(), "1");
    assert.match(read(RENAMED), /NewThingPort/);
  });
});

/** `user.ts` reaches the port through a barrel that never names it. */
function addBarrel() {
  write(BARREL, 'export * from "./old-thing-port";\n');
  write(
    USER,
    'import type { OldThingPort } from "./index";\nexport const use = (p: OldThingPort) => p.run();\n',
  );
  git("add", "-A");
  git("commit", "-qm", "barrel");
}

describe("a file the rename reaches only through an import", () => {
  it("is restored after a failed run", async () => {
    addBarrel();
    const barrel = read(BARREL);
    state.valid = false;

    const message = await failure();

    assert.equal(read(BARREL), barrel);
    assert.equal(status(), "");
    assert.match(fs.readFileSync(diffPathIn(message), "utf8"), /index\.ts/);
  });

  it("is committed and in the diff of a successful run", async () => {
    addBarrel();

    const result = await run({ autoCommit: true });

    assert.ok(result.success, result.success ? "" : result.error.message);
    assert.match(read(BARREL), /new-thing-port/);
    assert.equal(status(), "");
    assert.match(fs.readFileSync(result.value.diffPath, "utf8"), /index\.ts/);
  });
});

describe("restoring", () => {
  it.skipIf(process.platform === "win32")(
    "keeps the executable bit of a moved file",
    async () => {
      fs.chmodSync(at(PORT), 0o755);
      git("commit", "-qam", "executable");
      state.valid = false;

      await failure();

      assert.equal(fs.statSync(at(PORT)).mode & 0o777, 0o755);
      assert.equal(status(), "");
    },
  );

  it("names a file edited after the rename and keeps the edit in the diff", async () => {
    state.valid = false;
    state.duringValidation = () =>
      fs.appendFileSync(at(RENAMED), "// added meanwhile\n");

    const message = await failure();

    assert.match(message, /Edited after the rename.*new-thing-port\.ts/);
    assert.match(
      fs.readFileSync(diffPathIn(message), "utf8"),
      /added meanwhile/,
    );
  });
});

describe("a successful run", () => {
  it("leaves the changes uncommitted and saves their diff", async () => {
    state.duringValidation = () => write("stray.txt", "made meanwhile\n");

    const result = await run();

    assert.ok(result.success, result.success ? "" : result.error.message);
    assert.equal(result.value.committed, false);
    assert.equal(commits(), "1");
    const { diffPath } = result.value;
    assert.equal(path.dirname(diffPath), at(".hexagen/refactor"), diffPath);
    const diff = fs.readFileSync(diffPath, "utf8");
    assert.match(diff, /new-thing-port\.ts/);
    assert.match(diff, /user\.ts/);
    assert.doesNotMatch(diff, /stray/);
    assert.doesNotMatch(status(), /\.hexagen/);
  });

  it("commits the renamed files and nothing else, without a shell", async () => {
    state.duringValidation = () => write("stray.txt", "made meanwhile\n");
    const commitMessage = 'rename "$(touch injected)" `touch injected`';

    const result = await run({ autoCommit: true, commitMessage });

    assert.ok(result.success, result.success ? "" : result.error.message);
    assert.equal(commits(), "2");
    assert.equal(git("log", "-1", "--format=%s").trim(), commitMessage);
    assert.equal(fs.existsSync(at("injected")), false);
    assert.deepEqual(
      git("show", "--no-renames", "--name-only", "--format=")
        .trim()
        .split("\n"),
      [RENAMED, PORT, USER],
    );
    assert.equal(status(), "?? stray.txt\n");
  });
});

describe("the --auto-commit flag", () => {
  for (const [command, register] of [
    ["rename-port", registerRenamePortCommand],
    ["rename-use-case", registerRenameUseCaseCommand],
    ["rename-entity", registerRenameEntityCommand],
  ] as const) {
    it(`is off unless given to ${command}`, async () => {
      for (const flags of [[], ["--no-auto-commit"], ["--auto-commit"]]) {
        const parent = new Command();
        register(parent);
        await parent.parseAsync([command, "A", "B", ...flags], {
          from: "user",
        });
      }
      assert.deepEqual(
        state.cliOptions.map((options) => options.autoCommit),
        [false, false, true],
      );
    });

    it(`trusts ${command} only when --trust is given`, async () => {
      for (const flags of [
        [],
        ["--auto-commit"],
        ["--skip-validation"],
        ["--trust"],
      ]) {
        const parent = new Command();
        register(parent);
        await parent.parseAsync([command, "A", "B", ...flags], {
          from: "user",
        });
      }
      assert.deepEqual(
        state.cliOptions.map((options) => options.trust),
        [false, false, false, true],
      );
    });
  }
});
