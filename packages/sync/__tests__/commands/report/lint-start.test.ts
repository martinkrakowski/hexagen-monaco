/**
 * Real starts of a small fake `hexagen-lint`, from a folder with a space in
 * its name. Nothing is mocked: the start itself is the subject.
 *
 * Windows keeps its shell start of the `.cmd` shim without `--root`, so the
 * argument assertions differ there; every other claim is the same.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { reportCommand } from "../../../src/commands/report/index.js";
import {
  LINT_OUTPUT_MAX_BYTES,
  createSpawnLintCollector,
} from "../../../src/commands/report/lint-collect.js";
import { writeBinStub } from "../../helpers/published-layout.js";

const WINDOWS = process.platform === "win32";
/** Node's default `maxBuffer`; a stream above it is killed unless raised. */
const NODE_DEFAULT_MAX_BUFFER = 1024 * 1024;

const FRESH = {
  rule: "npm-package-in-domain",
  file: "packages/billing/src/domain/invoice.ts",
  specifier: "zod",
  message: "zod is imported in the domain layer",
};
const lintJson = (fresh: unknown[]) =>
  JSON.stringify({ fresh, baselined: [], stale: [], expired: [] });

type BinKind = "shim" | "js";

let root: string;

/** Install `body` as the linter; it records its arguments in `argv.json`. */
async function installLinter(kind: BinKind, body: string): Promise<void> {
  const pkgDir = path.join(root, "node_modules", "@hexagen", "arch-linter");
  await fs.mkdir(pkgDir, { recursive: true });
  const script = path.join(pkgDir, "cli.cjs");
  await fs.writeFile(
    script,
    `require("node:fs").writeFileSync(${JSON.stringify(
      path.join(root, "argv.json"),
    )}, JSON.stringify(process.argv.slice(2)));\n${body}\n`,
    "utf8",
  );
  if (kind === "js") {
    // No `.bin` entry: resolution falls back to the package's `bin` target.
    await fs.writeFile(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ bin: { "hexagen-lint": "cli.cjs" } }),
      "utf8",
    );
    return;
  }
  await writeBinStub(path.join(root, "node_modules", ".bin"), "hexagen-lint", {
    sh: `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    cmd: `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`,
  });
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen report start "));
});

afterEach(async () => {
  // A stopped child can hold its working directory for a moment on Windows.
  await fs.rm(root, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
});

describe("createSpawnLintCollector starts the installed linter", () => {
  it.each<[BinKind, number, unknown[]]>([
    ["shim", 0, []],
    ["shim", 1, [FRESH]],
    ["js", 0, []],
    ["js", 1, [FRESH]],
  ])("as %s, exit %i with JSON on stdout", async (kind, exitCode, fresh) => {
    await installLinter(
      kind,
      `process.stdout.write(${JSON.stringify(lintJson(fresh) + "\n")});
process.exitCode = ${exitCode};`,
    );

    const drift = createSpawnLintCollector(root).collect();

    assert.equal(drift.failureReason, undefined);
    assert.equal(drift.collected, true);
    assert.deepEqual(
      drift.fresh.map(({ rule, file, specifier, message }) => ({
        rule,
        file,
        specifier,
        message,
      })),
      fresh,
    );
    const argv = JSON.parse(
      await fs.readFile(path.join(root, "argv.json"), "utf8"),
    ) as string[];
    assert.deepEqual(
      argv,
      WINDOWS
        ? ["--json", "--ratchet"]
        : ["--root", root, "--json", "--ratchet"],
    );
  });

  it("reads a result whose stdout and stderr both exceed Node's default buffer", async () => {
    const count = 2000;
    const message = "m".repeat(1024);
    assert.ok(count * message.length > NODE_DEFAULT_MAX_BUFFER);
    await installLinter(
      "js",
      `const fresh = Array.from({ length: ${count} }, (_, i) => ({
  rule: "r", file: "f" + i + ".ts", specifier: "", message: "m".repeat(1024),
}));
process.stderr.write("e".repeat(${count * 1024}));
process.stdout.write(JSON.stringify({ fresh, baselined: [], stale: [], expired: [] }) + "\\n");
process.exitCode = 1;`,
    );

    const drift = createSpawnLintCollector(root).collect();

    assert.equal(drift.failureReason, undefined);
    assert.equal(drift.fresh.length, count);
    assert.equal(drift.fresh.at(-1)?.file, `f${count - 1}.ts`);
  });

  it.each(["stdout", "stderr"])(
    "refuses a run that writes more than the limit to %s, even after a complete JSON line",
    async (stream) => {
      await installLinter(
        "js",
        `process.stdout.write(${JSON.stringify(lintJson([]) + "\n")}, () => {
  process.${stream}.on("error", () => process.exit(1));
  process.${stream}.write("x".repeat(${LINT_OUTPUT_MAX_BYTES + 1}));
});`,
      );

      const drift = createSpawnLintCollector(root).collect();

      assert.equal(drift.collected, false);
      assert.match(
        String(drift.failureReason),
        new RegExp(`more than ${LINT_OUTPUT_MAX_BYTES} bytes`),
      );
    },
  );

  // Windows: the time limit stops the shell and not the process it started,
  // which would then keep the fixture folder in use.
  it.skipIf(WINDOWS)(
    "refuses a run that exceeds the time limit, even after a complete JSON line",
    async () => {
      await installLinter(
        "js",
        `process.stdout.write(${JSON.stringify(lintJson([]) + "\n")});
setTimeout(() => {}, 60_000);`,
      );

      const drift = createSpawnLintCollector(root, 2_000).collect();

      assert.equal(drift.collected, false);
      assert.equal(drift.failureReason, "hexagen-lint timed out");
    },
  );

  // Windows has no signals: the same process ends with an exit code there.
  it.skipIf(WINDOWS)("names the signal that ended the linter", async () => {
    await installLinter(
      "js",
      `process.stderr.write("text on stderr\\n", () => process.kill(process.pid, "SIGKILL"));`,
    );

    const drift = createSpawnLintCollector(root).collect();

    assert.equal(drift.collected, false);
    assert.equal(drift.failureReason, "hexagen-lint was stopped by SIGKILL");
  });

  // Windows has no execute permission to take away.
  it.skipIf(WINDOWS)("says why a shim could not be started", async () => {
    await installLinter("shim", "");
    await fs.chmod(
      path.join(root, "node_modules", ".bin", "hexagen-lint"),
      0o644,
    );

    const drift = createSpawnLintCollector(root).collect();

    assert.equal(drift.collected, false);
    assert.match(String(drift.failureReason), /EACCES/);
  });

  it.each<BinKind>(["shim", "js"])(
    "as %s, repeats what the linter wrote to stderr when it exits 2 without a JSON result",
    async (kind) => {
      await installLinter(
        kind,
        `console.error("FATAL ERROR: Zero resolvable source files were scanned.\\n  Check tsconfig.base.json.");
process.exitCode = 2;`,
      );

      const drift = createSpawnLintCollector(root).collect();

      assert.equal(drift.collected, false);
      assert.equal(
        drift.failureReason,
        "hexagen-lint exited with code 2 and printed no JSON result: FATAL ERROR: Zero resolvable source files were scanned. Check tsconfig.base.json.",
      );
    },
  );

  it("repeats only the end of a long stderr text", async () => {
    await installLinter(
      "js",
      `console.error("e".repeat(100_000) + " FATAL ERROR: the last line");
process.exitCode = 2;`,
    );

    const reason = String(
      createSpawnLintCollector(root).collect().failureReason,
    );

    assert.match(
      reason,
      /exited with code 2 .*: …e+ FATAL ERROR: the last line$/,
    );
    assert.ok(reason.length < 2200, String(reason.length));
  });

  it("names the exit code when the linter prints nothing at all", async () => {
    await installLinter("js", "process.exitCode = 2;");

    const drift = createSpawnLintCollector(root).collect();

    assert.equal(drift.collected, false);
    assert.match(
      String(drift.failureReason),
      /exited with code 2 and printed no JSON result; run hexagen-lint/,
    );
  });

  it("says so when the linter's JSON line cannot be parsed", async () => {
    await installLinter(
      "js",
      `process.stdout.write('{"fresh":[}\\n'); process.exitCode = 1;`,
    );

    const drift = createSpawnLintCollector(root).collect();

    assert.equal(drift.collected, false);
    assert.match(String(drift.failureReason), /not valid JSON/);
  });

  it("says so when the linter's JSON line has no lists of findings", async () => {
    await installLinter("js", `process.stdout.write("{}\\n");`);

    const drift = createSpawnLintCollector(root).collect();

    assert.equal(drift.collected, false);
    assert.match(String(drift.failureReason), /without readable fresh/);
  });

  it("says so when no linter is installed", () => {
    const drift = createSpawnLintCollector(root).collect();

    assert.equal(drift.collected, false);
    assert.equal(drift.failureReason, "hexagen-lint binary was not found");
  });
});

describe("reportCommand without a collector", () => {
  it("starts the linter itself and lists its finding in the report", async () => {
    await fs.mkdir(path.join(root, ".architecture"));
    await fs.writeFile(
      path.join(root, ".architecture", "manifest.yaml"),
      `system: acme-billing
scope: acme
architecture: modular-monolith
bounded_contexts:
  - name: shared
    type: shared-kernel
    layers:
      domain: {}
`,
      "utf8",
    );
    await installLinter(
      "shim",
      `process.stdout.write(${JSON.stringify(lintJson([FRESH]) + "\n")});
process.exitCode = 1;`,
    );

    const written = await reportCommand({ cwd: root });

    const markdown = await fs.readFile(written.markdownPath, "utf8");
    assert.match(markdown, /\| 1 \| 0 \| 0 \| 0 \|/);
    assert.ok(
      markdown.includes(`- \`${FRESH.rule}\` \`${FRESH.file}\` (\`zod\`)`),
      markdown,
    );
    assert.doesNotMatch(markdown, /was not collected/);
  });
});
