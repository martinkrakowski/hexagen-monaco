/**
 * `--pr-diff` compares the rule files with the base ref: what the built bin
 * prints, writes and exits with. The classifier itself is tested apart from git
 * in rules-loosened.test.ts. Runs `dist/cli.js`.
 */
import { afterEach, beforeAll, describe, it } from "vitest";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RuleLoosening } from "../src/rules-loosened.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "dist", "cli.js");
const BASE = "refs/heads/main";
const CONFIG = ".architecture/invariants/linter-config.yaml";
const LAYOUT = ".architecture/layout.yaml";

const billing = (dependsOn: string) =>
  `name: billing\ntype: core\ndescription: Billing\ndepends_on: [${dependsOn}]\n`;

const FILES: Record<string, string> = {
  // A split manifest, so reading the base has to follow `file:` pointers.
  ".architecture/manifest.yaml": `version: "2.0"
description: Fixture
system: acme-app
scope: acme
architecture: modular-monolith
bounded_contexts:
  - name: billing
    file: contexts/billing.yaml
  - name: orders
    file: contexts/orders.yaml
`,
  ".architecture/contexts/billing.yaml": billing(""),
  ".architecture/contexts/orders.yaml":
    "name: orders\ntype: core\ndescription: Orders\n",
  ".architecture/invariants/layer-rules.yaml": `layers:
  domain:
    access_rule: internal-only
    allowed_imports: ["@acme/shared"]
  application:
    access_rule: ports-only
    allowed_imports: ["domain", "@acme/shared"]
`,
  ".architecture/invariants/linter-config.yaml":
    'global_whitelist: ["@acme/shared"]\n',
  "tsconfig.base.json": `{ "compilerOptions": { "target": "ES2022", "module": "NodeNext", "moduleResolution": "NodeNext", "strict": true } }\n`,
  "package.json": `{ "name": "fixture-root", "private": true, "workspaces": ["packages/*"] }\n`,
  "packages/billing/src/index.ts": "export const billing = 1;\n",
  "packages/billing/src/gen/a.ts": "export const a = 1;\n",
  "packages/orders/src/index.ts": "export const orders = 1;\n",
};

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runLinter(root: string, ...args: string[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [CLI, "--root", root, ...args],
      { cwd: root, timeout: 120_000, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          reject(error);
          return;
        }
        resolve({
          code: typeof error?.code === "number" ? error.code : 0,
          stdout,
          stderr,
        });
      },
    );
  });
}

const prDiff = (root: string, ...args: string[]) =>
  runLinter(root, "--pr-diff", "--base-ref", BASE, ...args);

const show = (r: RunResult) =>
  `exit=${r.code}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;

interface Loosened {
  compared: boolean;
  reason: string | null;
  entries: RuleLoosening[];
}
function loosened(r: RunResult): Loosened {
  return (JSON.parse(r.stdout) as { rulesLoosened: Loosened }).rulesLoosened;
}

const roots: string[] = [];

async function write(root: string, files: Record<string, string>) {
  for (const [rel, contents] of Object.entries(files)) {
    const target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, "utf8");
  }
}

function git(root: string, ...args: string[]) {
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { cwd: root, stdio: "pipe" },
  );
}

/** `base` committed on main, `head` committed on a branch from it. */
async function repo(
  head: Record<string, string>,
  base: Record<string, string> = FILES,
  subdirectory = "",
  links: Record<string, string> = {},
): Promise<string> {
  const top = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "hexagen-lint-loosened-"),
  );
  roots.push(top);
  const root = path.join(top, subdirectory);
  await write(root, base);
  for (const [rel, target] of Object.entries(links)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.symlink(target, path.join(root, rel));
  }
  git(top, "init", "-q", "-b", "main");
  git(top, "add", "-A");
  git(top, "commit", "-q", "-m", "base");
  git(top, "checkout", "-q", "-b", "change");
  await write(root, head);
  git(top, "add", "-A");
  git(top, "commit", "-q", "--allow-empty", "-m", "head");
  return root;
}

describe("hexagen-lint --pr-diff — rules loosened", () => {
  beforeAll(async () => {
    await fs.stat(CLI);
  });
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((r) => fs.rm(r, { recursive: true, force: true })),
    );
  });

  it("reports loosened rules apart from violations and stays green", async () => {
    const root = await repo({
      ".architecture/contexts/billing.yaml": billing("orders"),
      ".architecture/layout.yaml": "ignore: [packages/billing/src/gen]\n",
      ".architecture/invariants/layer-rules.yaml": FILES[
        ".architecture/invariants/layer-rules.yaml"
      ]!.replace('["@acme/shared"]', '["@acme/shared", "application"]'),
    });
    const comment = path.join(root, "comment.md");
    const r = await prDiff(root, "--json", "--comment-file", comment);
    assert.equal(r.code, 0, show(r));
    const line = JSON.parse(r.stdout) as Record<string, unknown[]>;
    assert.deepEqual(line.fresh, []);
    assert.deepEqual(line.introduced, []);
    assert.equal(loosened(r).compared, true);
    assert.deepEqual(
      loosened(r).entries.map((e) => `${e.kind} ${e.subject}`),
      [
        "edge-permitted domain layer",
        "edge-permitted billing",
        "path-excluded packages/billing/src/gen",
      ],
    );
    const body = await fs.readFile(comment, "utf8");
    assert.match(body, /### Rules loosened \(3\)/);
    assert.match(body, /depends_on permits orders/);
    assert.doesNotMatch(body, /New violations/);
  });

  it("fails on them only with --fail-on-loosened", async () => {
    const root = await repo({
      ".architecture/contexts/billing.yaml": billing("orders"),
    });
    const human = await prDiff(root);
    assert.equal(human.code, 0, show(human));
    assert.match(human.stderr, /Rules loosened: 1/, show(human));
    const strict = await prDiff(root, "--fail-on-loosened");
    assert.equal(strict.code, 1, show(strict));
    assert.doesNotMatch(
      strict.stderr,
      /Architectural Integrity Check Failed/,
      show(strict),
    );
  });

  it("reports nothing, and writes no comment, for a tightened rule set", async () => {
    const root = await repo(FILES, {
      ...FILES,
      ".architecture/contexts/billing.yaml": billing("orders"),
    });
    const comment = path.join(root, "comment.md");
    const r = await prDiff(
      root,
      "--json",
      "--fail-on-loosened",
      "--comment-file",
      comment,
    );
    assert.equal(r.code, 0, show(r));
    assert.deepEqual(loosened(r), {
      compared: true,
      reason: null,
      entries: [],
    });
    assert.equal(await fs.readFile(comment, "utf8"), "");
  });

  it("works for a project in a subdirectory of the repository", async () => {
    const root = await repo(
      { ".architecture/contexts/billing.yaml": billing("orders") },
      FILES,
      "projects/acme",
    );
    const r = await prDiff(root, "--json");
    assert.equal(r.code, 0, show(r));
    assert.equal(loosened(r).entries.length, 1, show(r));
  });

  // Each entry needs the base file: without it the denial would be unknown, and
  // the older layer grant and ignore pattern would be listed as new as well.
  it("reads every base rule file of a project in a subdirectory", async () => {
    const LAYERS = ".architecture/invariants/layer-rules.yaml";
    const billingFile = ".architecture/contexts/billing.yaml";
    const deny =
      FILES[CONFIG]! +
      "package_rules:\n  - name: billing\n    cannot_import: [orders]\n";
    const root = await repo(
      {
        [CONFIG]: FILES[CONFIG]!,
        [LAYERS]: FILES[LAYERS]!.replace(
          '["@acme/shared"]',
          '["@acme/shared", "application"]',
        ),
        [LAYOUT]:
          "ignore: [packages/billing/src/gen, packages/orders/src/gen]\n",
      },
      {
        ...FILES,
        [billingFile]: billing("orders"),
        [CONFIG]: deny,
        [LAYOUT]: "ignore: [packages/billing/src/gen]\n",
        "packages/orders/src/gen/a.ts": "export const a = 1;\n",
      },
      "projects/acme",
    );
    const r = await prDiff(root, "--json");
    assert.equal(r.code, 0, show(r));
    assert.equal(loosened(r).compared, true, show(r));
    assert.deepEqual(
      loosened(r)
        .entries.map((e) => `${e.kind} ${e.subject} ${e.source}`)
        .sort(),
      [
        `edge-permitted domain layer ${LAYERS}`,
        `path-excluded packages/orders/src/gen ${LAYOUT}`,
        `rule-off billing ${CONFIG}`,
      ],
      show(r),
    );
  });

  // Creating a symlink needs a privilege on Windows.
  it.skipIf(process.platform === "win32")(
    "reads a rule file that is a symlink at the base",
    async () => {
      const { [CONFIG]: text, ...rest } = FILES;
      const root = await repo({}, { ...rest, "shared/lint.yaml": text! }, "", {
        [CONFIG]: "../../shared/lint.yaml",
        ".architecture/notes.yaml": "nowhere.yaml",
      });
      await fs.writeFile(
        path.join(root, "shared/lint.yaml"),
        'global_whitelist: ["@acme/shared", "@acme/orders"]\n',
        "utf8",
      );
      const r = await prDiff(root, "--json");
      assert.equal(r.code, 0, show(r));
      assert.deepEqual(
        loosened(r).entries.map((e) => e.change),
        ["global_whitelist permits @acme/orders"],
      );
    },
  );

  /** Green without the flag, with the reason; exit 2 with it. */
  async function assertNotCompared(root: string, reason: RegExp) {
    const r = await prDiff(root, "--json");
    assert.equal(r.code, 0, show(r));
    assert.equal(loosened(r).compared, false, show(r));
    assert.match(loosened(r).reason ?? "", reason);
    assert.match(r.stderr, /Rules loosened: not compared/, show(r));
    const strict = await prDiff(root, "--json", "--fail-on-loosened");
    assert.equal(strict.code, 2, show(strict));
    assert.equal(strict.stdout, "");
    assert.match(strict.stderr, reason);
  }

  it.each([
    [CONFIG, "global_whitelist: [\n", /linter-config\.yaml/],
    [
      CONFIG,
      "application_packages: true\n",
      /linter-config\.yaml: application_packages: /,
    ],
    [LAYOUT, "ignroe: []\n", /layout\.yaml/],
    [
      ".architecture/contexts/billing.yaml",
      "name: 7\n",
      /billing.*validation failed/,
    ],
  ])(
    "lets the change that repairs an unreadable %s pass, and says it was not compared",
    async (file, broken, reason) => {
      const base = { ...FILES, [file]: broken };
      const repaired = { [file]: FILES[file] ?? "ignore: []\n" };
      await assertNotCompared(await repo(repaired, base), reason);
    },
  );

  // A path in the reason names what could not be followed. Every head replaces
  // the link by the file, so only the base is in question.
  it
    .skipIf(process.platform === "win32")
    .each<[string, Record<string, string>, RegExp]>([
      ["to a missing file", { [CONFIG]: "nowhere.yaml" }, /does not lead to/],
      ["to itself", { [CONFIG]: "linter-config.yaml" }, /more than 8 links/],
      ["out of the repository", { [CONFIG]: "../../../x.yaml" }, /followed/],
      ["to an absolute path", { [CONFIG]: "/etc/x.yaml" }, /leaves the repo/],
      [
        "of a whole directory",
        { ".architecture/invariants": "../shared" },
        /invariants is a link/,
      ],
      [
        "of a context file to a missing file",
        { ".architecture/contexts/billing.yaml": "nowhere.yaml" },
        /billing\.yaml is a symbolic link that does not lead to/,
      ],
    ])(
    "does not take a link %s for an absent file",
    async (_title, links, reason) => {
      const linked = Object.keys(links)[0]!;
      const base = Object.fromEntries(
        Object.entries(FILES).filter(([file]) => !file.startsWith(linked)),
      );
      const root = await repo({}, base, "", links);
      await fs.rm(path.join(root, linked));
      await write(root, FILES);
      await assertNotCompared(root, reason);
    },
  );

  it("exits 2 for a base ref git cannot resolve, with or without the flag", async () => {
    const root = await repo({});
    for (const flags of [[], ["--fail-on-loosened"]]) {
      const r = await runLinter(
        root,
        "--pr-diff",
        "--base-ref",
        "refs/heads/absent",
        ...flags,
      );
      assert.equal(r.code, 2, show(r));
    }
  });

  it("says there were no rules to loosen when the base has no manifest", async () => {
    const root = await repo(FILES, { "README.md": "before\n" });
    const r = await prDiff(root, "--json");
    assert.equal(r.code, 0, show(r));
    assert.equal(loosened(r).compared, false);
    assert.match(loosened(r).reason ?? "", /no architecture manifest/);
    const strict = await prDiff(root, "--fail-on-loosened");
    assert.equal(strict.code, 0, show(strict));
  });

  it("reports a run without --pr-diff as not compared, and refuses to fail on it", async () => {
    const root = await repo({});
    const r = await runLinter(root, "--json");
    assert.equal(r.code, 0, show(r));
    assert.equal(loosened(r).compared, false);
    const refused = await runLinter(root, "--fail-on-loosened");
    assert.equal(refused.code, 2, show(refused));
  });
});
