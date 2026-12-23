/**
 * A small lintable project and the built linter, for the CLI suites of the
 * opt-in rules. Runs `dist/cli.js` (turbo wires this package's `test` to its
 * own `build`).
 */
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { VerdictAssumptions } from "../../src/verdict-assumptions.js";

export const CLI = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "dist",
  "cli.js",
);
export const LINTER_CONFIG = ".architecture/invariants/linter-config.yaml";

const FILES: Readonly<Record<string, string>> = {
  ".architecture/manifest.yaml": `system: acme-app
scope: acme
architecture: modular-monolith
bounded_contexts:
  - { name: billing, type: core, description: Billing }
  - { name: orders, type: core, description: Orders }
  - { name: shared, type: shared-kernel, description: Shared }
`,
  ".architecture/invariants/layer-rules.yaml": `layers:
  domain:
    access_rule: internal-only
    allowed_imports: ["@acme/shared"]
  application:
    access_rule: ports-only
    allowed_imports: ["domain", "@acme/shared"]
`,
  [LINTER_CONFIG]: "global_whitelist: []\n",
  "tsconfig.base.json": `{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler", "strict": true, "jsx": "react-jsx", "baseUrl": ".", "paths": { "@acme/*": ["packages/*/src/index.ts"], "@/*": ["packages/billing/src/*"] } } }\n`,
  "package.json": `{ "name": "fixture-root", "private": true, "workspaces": ["packages/*"] }\n`,
  "packages/billing/src/index.ts": "export const billing = 1;\n",
  "packages/orders/src/index.ts": "export const order = 1;\n",
  "packages/shared/src/index.ts": "export const ok = 1;\n",
};

export interface LintResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface LintReport {
  code: number;
  /** `rule file specifier` of every fresh finding, in report order. */
  fresh: string[];
  baselined: string[];
  keys: string[];
  assumptions: VerdictAssumptions;
}

export function runLint(root: string, ...args: string[]): Promise<LintResult> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [CLI, "--root", root, ...args],
      { cwd: root, timeout: 120_000, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        // No exit code: the process never ran to completion.
        if (error && typeof error.code !== "number") {
          reject(error);
          return;
        }
        const code = typeof error?.code === "number" ? error.code : 0;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

/** `--json`, reduced to what the suites compare. */
export async function lintReport(root: string): Promise<LintReport> {
  const { code, stdout, stderr } = await runLint(root, "--json");
  if (stdout.trim() === "") throw new Error(`exit ${code}\n${stderr}`);
  const line = JSON.parse(stdout) as Record<string, unknown>;
  const findings = (key: string) =>
    (line[key] as { rule: string; file: string; specifier: string }[]).map(
      (f) => `${f.rule} ${f.file} ${f.specifier}`,
    );
  return {
    code,
    fresh: findings("fresh"),
    baselined: findings("baselined"),
    keys: Object.keys(line),
    assumptions: line.assumptions as VerdictAssumptions,
  };
}

const roots: string[] = [];

export async function lintFixture(
  files: Readonly<Record<string, string>>,
): Promise<string> {
  // realpath: on macOS os.tmpdir() is a symlink and ts-morph reports realpaths.
  const root = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "hexagen-lint-opt-in-"),
  );
  roots.push(root);
  for (const [rel, text] of Object.entries({ ...FILES, ...files })) {
    const target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, text, "utf8");
  }
  return root;
}

export async function removeFixtures(): Promise<void> {
  await Promise.all(
    roots.splice(0).map((r) => fs.rm(r, { recursive: true, force: true })),
  );
}
