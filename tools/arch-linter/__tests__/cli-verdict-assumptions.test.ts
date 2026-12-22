/**
 * The assumptions block of a real run: what the built bin prints and exits with.
 *
 * The unit tests of verdict-assumptions.ts cannot see whether cli.ts feeds it,
 * so each case here pins one fact end to end. Runs `dist/cli.js`.
 */
import { afterEach, beforeAll, describe, it } from "vitest";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { VerdictAssumptions } from "../src/verdict-assumptions.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "dist", "cli.js");

const context = (name: string) =>
  `  - name: ${name}\n    type: core\n    description: ${name}\n    layers:\n      domain: {}\n`;
const manifest = (...names: string[]) =>
  `system: acme-app\nscope: acme\narchitecture: modular-monolith\nbounded_contexts:\n${names.map(context).join("")}`;

const LAYER_RULES = `layers:
  domain:
    access_rule: internal-only
    allowed_imports: ["@acme/shared"]
`;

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

const show = (r: RunResult) =>
  `exit=${r.code}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;

const roots: string[] = [];

async function fixture(files: Record<string, string> = {}): Promise<string> {
  const root = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "hexagen-lint-assumptions-"),
  );
  roots.push(root);
  const all: Record<string, string> = {
    ".architecture/manifest.yaml": manifest("billing"),
    ".architecture/invariants/layer-rules.yaml": LAYER_RULES,
    ".architecture/invariants/linter-config.yaml": "global_whitelist: []\n",
    "tsconfig.base.json": `{ "compilerOptions": { "target": "ES2022", "module": "NodeNext", "moduleResolution": "NodeNext", "strict": true } }\n`,
    "package.json": `{ "name": "fixture-root", "private": true, "workspaces": ["packages/*"] }\n`,
    "packages/billing/src/domain/index.ts": "export const billing = 1;\n",
    ...files,
  };
  for (const [rel, contents] of Object.entries(all)) {
    const target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, "utf8");
  }
  return root;
}

async function assumptionsOf(
  root: string,
  ...args: string[]
): Promise<{ result: RunResult; assumptions: VerdictAssumptions }> {
  const result = await runLinter(root, "--json", ...args);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, show(result));
  const line = JSON.parse(lines[0]!) as {
    schemaVersion: number;
    assumptions: VerdictAssumptions;
  };
  assert.equal(line.schemaVersion, 1);
  return { result, assumptions: line.assumptions };
}

describe("hexagen-lint — what the verdict rests on", () => {
  beforeAll(async () => {
    await fs.stat(CLI);
  });
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((r) => fs.rm(r, { recursive: true, force: true })),
    );
  });

  it("prints one summary line on a clean run, and the entries only with --assumptions", async () => {
    const root = await fixture();
    const short = await runLinter(root);
    assert.equal(short.code, 0, show(short));
    assert.equal(
      short.stdout.split("\n").filter((l) => l.includes("Assumptions:")).length,
      1,
      show(short),
    );
    assert.doesNotMatch(short.stdout, /Opt-in rules off:/);
    const long = await runLinter(root, "--assumptions");
    assert.match(long.stdout, /Opt-in rules off:/, show(long));
  });

  it("names a module whose root was not found and stays green (finding 0002)", async () => {
    const root = await fixture({
      ".architecture/manifest.yaml": manifest("billing", "ordres"),
    });
    const { result, assumptions } = await assumptionsOf(root);
    assert.equal(result.code, 0, show(result));
    assert.deepEqual(assumptions.moduleRootsMissing, [
      { module: "ordres", root: "packages/ordres" },
    ]);
    assert.match(result.stderr, /'ordres'.*packages\/ordres/, show(result));
  });

  it("fails on a missing root under --strict-assumptions, without a violation banner", async () => {
    const root = await fixture({
      ".architecture/manifest.yaml": manifest("billing", "ordres"),
    });
    const r = await runLinter(root, "--strict-assumptions");
    assert.equal(r.code, 1, show(r));
    assert.match(r.stderr, /'ordres': root directory not found/, show(r));
    assert.doesNotMatch(r.stderr, /Architectural Integrity Check Failed/);
    assert.doesNotMatch(r.stdout, /Architecture is compliant/);
    const clean = await runLinter(await fixture(), "--strict-assumptions");
    assert.equal(clean.code, 0, show(clean));
  });

  it("reports a missing layer-rules.yaml", async () => {
    const root = await fixture();
    await fs.rm(path.join(root, ".architecture/invariants/layer-rules.yaml"));
    const { result, assumptions } = await assumptionsOf(root);
    assert.equal(result.code, 0, show(result));
    assert.deepEqual(
      assumptions.ruleFilesMissing.map((f) => f.file),
      [".architecture/invariants/layer-rules.yaml"],
    );
  });

  it("reports a config key no rule reads", async () => {
    const root = await fixture({
      ".architecture/invariants/linter-config.yaml": "global_whitlist: []\n",
    });
    const { result, assumptions } = await assumptionsOf(root);
    assert.equal(result.code, 0, show(result));
    assert.deepEqual(
      assumptions.unknownConfigKeys.map((k) => k.key),
      ["global_whitlist"],
    );
  });

  it("names a rule the settings make inactive, and stays green", async () => {
    const layers = `${LAYER_RULES}  application:
    access_rule: ports-only
    allowed_imports: ["domain", "@acme/shared"]
`;
    const file = ".architecture/invariants/layer-rules.yaml";
    const on = await assumptionsOf(await fixture({ [file]: layers }));
    assert.equal(on.result.code, 0, show(on.result));
    assert.deepEqual(
      on.assumptions.rulesInactive.map((r) => r.rule),
      ["application-layer-import"],
    );
    const off = await assumptionsOf(
      await fixture({
        [file]: `${layers}shared_kernel:\n  package: shared\n  allowed_in_all_layers: false\n`,
      }),
    );
    assert.deepEqual(off.assumptions.rulesInactive, []);
  });

  it("counts the files each ignore pattern hides", async () => {
    const root = await fixture({
      ".architecture/layout.yaml":
        "ignore:\n  - packages/billing/src/gen\n  - packages/billing/src/gen/a.ts\n  - packages/nothing\n",
      "packages/billing/src/gen/a.ts": "export const a = 1;\n",
      "packages/billing/src/gen/b.ts": "export const b = 1;\n",
    });
    const { assumptions } = await assumptionsOf(root);
    assert.deepEqual(assumptions.ignoredPaths, [
      { pattern: "packages/billing/src/gen", filesHidden: 2 },
      { pattern: "packages/billing/src/gen/a.ts", filesHidden: 1 },
      { pattern: "packages/nothing", filesHidden: 0 },
    ]);
    assert.equal(assumptions.filesHidden, 2);
  });

  it("reports the marker check it could not make for lack of a package.json", async () => {
    const root = await fixture({
      ".architecture/invariants/linter-config.yaml":
        "subpath_conventions:\n  server:\n    allowed_consumers: []\n    enforcement: error\n    require_marker: true\n",
    });
    const { assumptions } = await assumptionsOf(root);
    assert.deepEqual(assumptions.modulesSkipped, [
      {
        module: "billing",
        check: "server-marker-missing",
        reason: "no packages/billing/package.json",
      },
    ]);
  });

  describe("with git", () => {
    const VIOLATION = 'import x from "left-pad";\nexport const y = x;\n';
    const ACCEPTED = "packages/billing/src/domain/accepted.ts";
    const NEW = "packages/billing/src/domain/fresh.ts";

    const git = (root: string, ...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
        { cwd: root, stdio: "pipe" },
      );

    async function repo(): Promise<string> {
      const root = await fixture({
        [ACCEPTED]: VIOLATION,
        ".architecture/arch-lint-baseline.json": JSON.stringify({
          version: 1,
          entries: [
            {
              rule: "npm-package-in-domain",
              file: ACCEPTED,
              specifier: "left-pad",
            },
          ],
        }),
      });
      git(root, "init", "-q", "-b", "main");
      git(root, "add", "-A");
      git(root, "commit", "-q", "-m", "base");
      return root;
    }

    it("--staged gives no verdict and does not call a live baseline entry stale", async () => {
      const root = await repo();
      await fs.writeFile(path.join(root, NEW), VIOLATION, "utf8");
      const r = await runLinter(root, "--staged");
      assert.equal(r.code, 0, show(r));
      assert.match(r.stdout, /Partial check, no verdict/, show(r));
      assert.doesNotMatch(r.stdout, /Architecture is compliant/, show(r));
      assert.doesNotMatch(r.stderr, /no longer reproduces/, show(r));
      const { assumptions } = await assumptionsOf(root, "--staged");
      assert.equal(assumptions.coverage, "partial");
    });

    it("--staged says it is partial on a failing run too", async () => {
      const root = await repo();
      await fs.writeFile(path.join(root, NEW), VIOLATION, "utf8");
      git(root, "add", "-A");
      const text = await runLinter(root, "--staged");
      assert.equal(text.code, 1, show(text));
      assert.match(text.stdout, /Partial check, no verdict/, show(text));
      assert.doesNotMatch(text.stderr, /Partial check/, show(text));
      const { assumptions } = await assumptionsOf(root, "--staged");
      assert.equal(assumptions.coverage, "partial");
    });

    it("--staged still names an entry that no longer reproduces anywhere", async () => {
      const root = await repo();
      await fs.writeFile(
        path.join(root, ACCEPTED),
        "export const y = 1;\n",
        "utf8",
      );
      const r = await runLinter(root, "--staged");
      assert.match(r.stderr, /no longer reproduces/, show(r));
    });

    it("says whether a base ref was compared", async () => {
      const root = await repo();
      const without = await assumptionsOf(root);
      assert.deepEqual(without.assumptions.baseRef, {
        compared: false,
        ref: null,
      });
      assert.equal(without.assumptions.baselineAccepted.length, 1);
      const ref = "refs/heads/main";
      const compared = await assumptionsOf(
        root,
        "--pr-diff",
        "--base-ref",
        ref,
      );
      assert.deepEqual(compared.assumptions.baseRef, { compared: true, ref });
    });
  });
});
