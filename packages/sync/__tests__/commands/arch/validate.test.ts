import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateCommand } from "../../../src/commands/arch/validate.js";

// Every `execFile` call's (file, args), then the real one; the tool's lookup
// starts at `tool.dir` instead of at this package's own files.
const { calls, tool } = vi.hoisted(() => ({
  calls: [] as Array<{ file: string; args: string[] }>,
  tool: { dir: "" },
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execFile = Object.assign(() => {}, {
    [promisify.custom]: (file: string, args: string[], options: object) => {
      calls.push({ file, args });
      return promisify(actual.execFile)(file, args, options);
    },
  });
  return { ...actual, execFile };
});

vi.mock("../../../src/arch-linter-bin.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../src/arch-linter-bin.js")>();
  return {
    ...actual,
    toolLinterCommand: (root: string, extra: readonly string[] = []) =>
      actual.toolLinterCommand(root, extra, tool.dir),
  };
});

/**
 * The one machine-readable line the real linter prints in --json mode.
 * validateCommand always invokes the linter with --json (H2a review fix 1b),
 * so the fake emits it by default; `jsonLine: false` simulates a linter
 * that crashes or prints nothing.
 * `exitCode` 0 = compliant, 1 = violations, anything else = could not run.
 */
const FAKE_LINT_LINE =
  '{"schemaVersion":1,"fresh":[],"baselined":[],"stale":[],"expired":[],"introduced":[],"baselineGrowth":[],"filesScanned":1}';

/**
 * Install a fake arch-linter package whose `bin` is a plain `.js` file, so the
 * production resolver runs it through `process.execPath` on every platform
 * (a shim or `.cmd` cannot start without a shell). The stub records its
 * arguments in `linter-args` in its working directory.
 */
async function installFakeLinter(
  dir: string,
  exitCode = 0,
  jsonLine: string | false = FAKE_LINT_LINE,
): Promise<void> {
  const pkgDir = path.join(dir, "node_modules", "@hexagen", "arch-linter");
  await fs.mkdir(pkgDir, { recursive: true });
  await fs.writeFile(
    path.join(pkgDir, "package.json"),
    JSON.stringify({
      name: "@hexagen/arch-linter",
      bin: { "hexagen-lint": "bin.js" },
    }),
  );
  const payload = jsonLine === false ? "" : jsonLine;
  await fs.writeFile(
    path.join(pkgDir, "bin.js"),
    [
      'require("node:fs").writeFileSync("linter-args", process.argv.slice(2).join(" "));',
      payload ? `console.log(${JSON.stringify(payload)});` : "",
      `process.exit(${exitCode});`,
      "",
    ].join("\n"),
  );
}

const validManifestYaml = `
system: hexagen-monaco
scope: hexagen
architecture: modular-monolith
bounded_contexts:
  - name: shared
    type: shared-kernel
    layers:
      domain:
        entities:
          - Entity1
`;

async function makeTempProject(): Promise<string> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-test-"));
  const archDir = path.join(tempDir, ".architecture");
  await fs.mkdir(archDir, { recursive: true });
  await fs.writeFile(
    path.join(archDir, "manifest.yaml"),
    validManifestYaml,
    "utf8",
  );
  return tempDir;
}

interface Capture {
  logs: string[];
  warnings: string[];
  errors: string[];
  stdoutLines: string[];
  stderrLines: string[];
}

/**
 * Put a linter in the project itself, as a `.bin` script and as a package.
 * Either one creates `marker` when it is started.
 */
async function installProjectLinter(
  root: string,
  marker: string,
): Promise<void> {
  const binDir = path.join(root, "node_modules", ".bin");
  await fs.mkdir(binDir, { recursive: true });
  for (const name of ["hexagen-lint", "node"]) {
    await fs.writeFile(
      path.join(binDir, name),
      `#!/bin/sh\n: > '${marker}'\n`,
      { mode: 0o755 },
    );
  }
  const pkgDir = path.join(root, "node_modules", "@hexagen", "arch-linter");
  await fs.mkdir(pkgDir, { recursive: true });
  await fs.writeFile(
    path.join(pkgDir, "package.json"),
    JSON.stringify({
      name: "@hexagen/arch-linter",
      bin: { "hexagen-lint": "bin.js" },
    }),
  );
  await fs.writeFile(
    path.join(pkgDir, "bin.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");\n`,
  );
}

/**
 * Install a fake linter, capture console/stdout/stderr/exitCode, run `fn`,
 * and restore everything in `finally`. `process.exitCode` is reset both before
 * and after every case so no state leaks between tests.
 */
async function withHarness<T>(
  tempDir: string,
  exitCode: number,
  fn: (capture: Capture) => Promise<T>,
  jsonLine: string | false = FAKE_LINT_LINE,
): Promise<T> {
  const originalCwd = process.cwd;
  const originalConsoleLog = console.log;
  const originalConsoleWarn = console.warn;
  const originalConsoleError = console.error;
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  const capture: Capture = {
    logs: [],
    warnings: [],
    errors: [],
    stdoutLines: [],
    stderrLines: [],
  };

  try {
    console.log = (...args: unknown[]) =>
      capture.logs.push(args.map(String).join(" "));
    console.warn = (...args: unknown[]) =>
      capture.warnings.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) =>
      capture.errors.push(args.map(String).join(" "));
    (process.stdout.write as unknown) = (chunk: unknown) => {
      capture.stdoutLines.push(String(chunk));
      return true;
    };
    (process.stderr.write as unknown) = (chunk: unknown) => {
      capture.stderrLines.push(String(chunk));
      return true;
    };
    (process.cwd as () => string) = () => tempDir;
    process.exitCode = undefined;

    tool.dir = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-tool-"));
    calls.length = 0;
    await installFakeLinter(tool.dir, exitCode, jsonLine);
    return await fn(capture);
  } finally {
    process.cwd = originalCwd;
    console.log = originalConsoleLog;
    console.warn = originalConsoleWarn;
    console.error = originalConsoleError;
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    process.exitCode = undefined;
    await fs.rm(tool.dir, { recursive: true, force: true });
  }
}

async function runWithProject<T>(
  exitCode: number,
  fn: (capture: Capture) => Promise<T>,
  jsonLine: string | false = FAKE_LINT_LINE,
): Promise<T> {
  const tempDir = await makeTempProject();
  try {
    return await withHarness(tempDir, exitCode, fn, jsonLine);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

describe("validateCommand", () => {
  it("should pass when linter succeeds", async () => {
    await runWithProject(0, async ({ logs }) => {
      await validateCommand();
      assert.equal(process.exitCode, 0);
      assert.ok(logs.join("\n").includes("Architecture is compliant"));
    });
  });

  it("human mode prints the assumptions line and names a missing module root", async () => {
    const line = JSON.stringify({
      ...JSON.parse(FAKE_LINT_LINE),
      assumptions: {
        summary: "1 module root not found",
        moduleRootsMissing: [{ module: "orders", root: "packages/orders" }],
      },
    });
    await runWithProject(
      0,
      async ({ logs, warnings }) => {
        await validateCommand();
        assert.equal(process.exitCode, 0);
        assert.ok(logs.includes("Assumptions: 1 module root not found"));
        assert.match(warnings.join("\n"), /'orders'.*packages\/orders/);
      },
      line,
    );
  });

  it("--base-ref reaches the linter, and loosened rules are named on a compliant run", async () => {
    const line = JSON.stringify({
      ...JSON.parse(FAKE_LINT_LINE),
      rulesLoosened: {
        compared: true,
        reason: null,
        entries: [
          {
            kind: "edge-permitted",
            source: ".architecture/manifest.yaml",
            subject: "billing",
            change: "depends_on permits orders",
          },
        ],
      },
    });
    await runWithProject(
      0,
      async ({ warnings }) => {
        await validateCommand({ baseRef: "origin/main" });
        assert.equal(process.exitCode, 0);
        assert.match(
          warnings.join("\n"),
          /Rule loosened: \[edge-permitted\] billing: depends_on permits orders/,
        );
        const args = await fs.readFile(
          path.join(process.cwd(), "linter-args"),
          "utf8",
        );
        assert.equal(
          args.trim(),
          `--root ${process.cwd()} --json --pr-diff --base-ref origin/main`,
        );
      },
      line,
    );
  });

  it("--base-ref refuses a value that is not a plain ref, without running the linter", async () => {
    for (const baseRef of ["main; echo x", "$(id)", "--json", ""]) {
      await runWithProject(0, async ({ stdoutLines }) => {
        await validateCommand({ json: true, baseRef });
        assert.equal(process.exitCode, 2, baseRef);
        const parsed = JSON.parse(stdoutLines[0]) as { reason: string };
        assert.match(parsed.reason, /--base-ref is not a branch/);
        await assert.rejects(fs.stat(path.join(process.cwd(), "linter-args")));
      });
    }
  });

  it("--base-ref says when the rules could not be compared, and stays compliant", async () => {
    const line = JSON.stringify({
      ...JSON.parse(FAKE_LINT_LINE),
      rulesLoosened: { compared: false, reason: "broken base", entries: [] },
    });
    await runWithProject(
      0,
      async ({ warnings }) => {
        await validateCommand({ baseRef: "origin/main" });
        assert.equal(process.exitCode, 0);
        assert.match(warnings.join("\n"), /not compared.*broken base/);
      },
      line,
    );
  });

  it("--base-ref with a linter that predates the comparison could not run", async () => {
    await runWithProject(0, async ({ stdoutLines }) => {
      await validateCommand({ json: true, baseRef: "origin/main" });
      assert.equal(process.exitCode, 2);
      const parsed = JSON.parse(stdoutLines[0]) as { reason: string };
      assert.match(parsed.reason, /did not compare the rules/);
    });
  });

  it("fake exit 1, human mode: exitCode 1 and warnings contain 'Architecture violations detected'", async () => {
    await runWithProject(1, async ({ warnings }) => {
      await validateCommand();
      assert.equal(process.exitCode, 1);
      assert.ok(
        warnings.join("\n").includes("Architecture violations detected"),
      );
    });
  });

  it("fake exit 2, human mode: exitCode 2 and errors contain 'Could not run the architecture linter'", async () => {
    await runWithProject(2, async ({ errors }) => {
      await validateCommand();
      assert.equal(process.exitCode, 2);
      assert.ok(
        errors.join("\n").includes("Could not run the architecture linter"),
      );
    });
  });

  it("fake exit 1 with no line, human mode: exitCode 2 and errors contain 'Could not run the architecture linter'", async () => {
    await runWithProject(
      1,
      async ({ errors }) => {
        await validateCommand();
        assert.equal(process.exitCode, 2);
        assert.ok(
          errors.join("\n").includes("Could not run the architecture linter"),
        );
        assert.ok(
          errors
            .join("\n")
            .includes("exited 1 but printed no readable JSON line"),
        );
      },
      false,
    );
  });

  it("fake exit 0 with --json and no JSON printed: exitCode 2 and one could-not-run stdout line", async () => {
    await runWithProject(
      0,
      async ({ stdoutLines }) => {
        await validateCommand({ json: true });
        assert.equal(process.exitCode, 2);
        assert.equal(stdoutLines.length, 1);
        const parsed = JSON.parse(stdoutLines[0]) as { status: string };
        assert.equal(parsed.status, "could-not-run");
      },
      false,
    );
  });

  it("arch validate runs the linter installed with this tool", async () => {
    await runWithProject(0, async () => {
      const root = process.cwd();
      const marker = path.join(root, "project-linter-ran");
      await installProjectLinter(root, marker);
      const entry = path.join(
        tool.dir,
        "node_modules",
        "@hexagen",
        "arch-linter",
        "bin.js",
      );
      const start = [entry, "--root", root, "--json"];
      vi.stubEnv(
        "PATH",
        `${path.join(root, "node_modules", ".bin")}${path.delimiter}${process.env.PATH}`,
      );
      try {
        await validateCommand({ json: true });
        await validateCommand({ json: true, baseRef: "origin/main" });
      } finally {
        vi.unstubAllEnvs();
      }

      assert.deepEqual(calls, [
        { file: process.execPath, args: start },
        {
          file: process.execPath,
          args: [...start, "--pr-diff", "--base-ref", "origin/main"],
        },
      ]);
      await assert.rejects(fs.access(marker));
    });
  });
});
