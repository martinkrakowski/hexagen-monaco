/**
 * Adapter-level tests for {@link LocalScanRunner}.
 *
 * Only the subprocess is faked — temp dir, zip unpack, artifact reads, and
 * cleanup run against the real filesystem.
 */
import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import { LocalScanRunner } from "../local-scan-runner.adapter";
import { removeInstalledPackages, scanChildEnv } from "../scan-child";
// NOT os.tmpdir(): staging moved under the application root so that
// `hexagen scan` can walk up from `--root` and find hexagen-lint. Asserting
// against the helper rather than a literal keeps this test honest about WHERE
// staging must be, instead of pinning it to whatever it happens to be.
import {
  resolveInstallationRoot,
  scanWorkspaceBaseDir,
} from "../workspace-root";
import {
  MAX_SCAN_ERROR_CHARS,
  MAX_SCAN_REPORT_CHARS,
  SCAN_TIMEOUT_MS,
} from "../limits";
import { DEFAULT_ZIP_UNPACK_LIMITS } from "../zip-unpack";

vi.mock("../scan-child", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../scan-child")>();
  return {
    ...actual,
    removeInstalledPackages: vi.fn(actual.removeInstalledPackages),
  };
});

const ROOT = "/repo/root";
const CLI = "/repo/packages/sync/dist/cli.js";
const NODE = "/usr/bin/node";
/** The smallest result line the CLI can print. */
const RESULT_LINE = '{"schemaVersion":"1.0.0"}';

async function zipBuffer(files: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) {
    zip.file(name, content);
  }
  return Buffer.from(await zip.generateAsync({ type: "uint8array" }));
}

function execFailure(
  code: number | string,
  stderr = "",
  stdout = "",
  message = "Command failed",
) {
  return Object.assign(new Error(message), { stderr, stdout, code });
}

function adapter(
  execFileAsync: (
    file: string,
    args: readonly string[],
    options: {
      cwd: string;
      timeout: number;
      maxBuffer: number;
      env: NodeJS.ProcessEnv;
    },
  ) => Promise<{ stdout: string; stderr: string }>,
) {
  return new LocalScanRunner(ROOT, execFileAsync, () => CLI, NODE);
}

describe("LocalScanRunner", () => {
  it("invokes execFile with argv including scan, --yes, and --root", async () => {
    let seen: { file: string; args: readonly string[]; cwd: string } | null =
      null;
    const zip = await zipBuffer({ "package.json": '{"name":"demo"}' });
    const inst = adapter(async (file, args, opts) => {
      seen = { file, args, cwd: opts.cwd };
      return { stdout: `Files scanned: 1\n${RESULT_LINE}\n`, stderr: "" };
    });

    const outcome = await inst.scanZip({ zip, projectName: "Demo" });

    assert.equal(outcome.kind, "scanned");
    assert.equal(
      outcome.kind === "scanned" ? outcome.result.verdict : "",
      "pass",
    );
    assert.ok(seen);
    const call = seen as unknown as {
      file: string;
      args: readonly string[];
      cwd: string;
    };
    assert.equal(call.file, NODE);
    assert.ok(call.args.includes("scan"));
    assert.ok(call.args.includes("--yes"));
    assert.ok(call.args.includes("--root"));
    const rootFlag = call.args[call.args.indexOf("--root") + 1];
    assert.ok(
      rootFlag.startsWith(path.join(scanWorkspaceBaseDir(), "hexagen-scan-")),
    );
    assert.equal(call.args[0], CLI);
  });

  it("gives each scan a parent folder that holds nothing else", async () => {
    const zip = await zipBuffer({ "package.json": "{}" });
    const parents: string[] = [];
    const inst = adapter(async (_f, _args, opts) => {
      const parent = path.dirname(opts.cwd);
      parents.push(parent);
      assert.notEqual(parent, scanWorkspaceBaseDir());
      assert.deepEqual(await readdir(parent), [path.basename(opts.cwd)]);
      return { stdout: "", stderr: "" };
    });

    await Promise.all([
      inst.scanZip({ zip, projectName: "One" }),
      inst.scanZip({ zip, projectName: "Two" }),
    ]);

    assert.equal(new Set(parents).size, 2);
    for (const parent of parents) {
      await assert.rejects(() => readdir(parent), /ENOENT/);
    }
  });

  it("starts the CLI without the project's packages, in a fixed environment", async () => {
    const zip = await zipBuffer({
      "package.json": "{}",
      "node_modules/a/package.json": "{}",
    });
    let present: string[] = [];
    let env: NodeJS.ProcessEnv | null = null;
    let cwd = "";
    const inst = adapter(async (_f, _args, opts) => {
      cwd = opts.cwd;
      env = opts.env;
      present = await readdir(opts.cwd);
      return { stdout: "", stderr: "" };
    });

    await inst.scanZip({ zip, projectName: "Demo" });

    assert.deepEqual(present, ["package.json"]);
    assert.deepEqual(env, scanChildEnv(cwd));
  });

  it("does not start the CLI when the folder cannot be prepared", async () => {
    vi.mocked(removeInstalledPackages).mockRejectedValueOnce(
      new Error("EACCES"),
    );
    let started = 0;
    const inst = adapter(async () => {
      started += 1;
      return { stdout: "", stderr: "" };
    });

    const outcome = await inst.scanZip({
      zip: await zipBuffer({ "package.json": "{}" }),
      projectName: "Demo",
    });

    assert.equal(outcome.kind, "scanned");
    assert.equal(
      outcome.kind === "scanned" ? outcome.result.verdict : "",
      "could-not-run",
    );
    assert.equal(started, 0);
  });

  it("classifies exit 0 as pass and reads a layout excerpt", async () => {
    const zip = await zipBuffer({ "package.json": "{}" });
    const inst = adapter(async (_f, args) => {
      const root = args[args.indexOf("--root") + 1];
      await mkdir(path.join(root, ".architecture"), { recursive: true });
      await writeFile(
        path.join(root, ".architecture", "layout.yaml"),
        "contexts:\n  demo:\n    root: packages/demo\n",
      );
      return { stdout: `Files scanned: 4\n${RESULT_LINE}\n`, stderr: "" };
    });

    const outcome = await inst.scanZip({ zip, projectName: "Demo" });
    assert.equal(outcome.kind, "scanned");
    if (outcome.kind !== "scanned") return;
    assert.equal(outcome.result.verdict, "pass");
    assert.equal(outcome.result.exitCode, 0);
    assert.equal(outcome.result.filesScanned, 4);
    assert.match(outcome.result.layoutExcerpt ?? "", /contexts:/);
  });

  it("classifies exit 1 as violations", async () => {
    const zip = await zipBuffer({ "package.json": "{}" });
    const inst = adapter(async () => {
      throw execFailure(
        1,
        "Layer Violation: domain imports infrastructure\n",
        RESULT_LINE,
      );
    });

    const outcome = await inst.scanZip({ zip, projectName: "Demo" });
    assert.equal(outcome.kind, "scanned");
    if (outcome.kind !== "scanned") return;
    assert.equal(outcome.result.verdict, "violations");
    assert.equal(outcome.result.exitCode, 1);
  });

  it("classifies exit 2 as could-not-run and surfaces the CLI error", async () => {
    const zip = await zipBuffer({ "package.json": "{}" });
    const inst = adapter(async () => {
      throw execFailure(2, "No workspace packages found.\n");
    });

    const outcome = await inst.scanZip({ zip, projectName: "Demo" });
    assert.equal(outcome.kind, "scanned");
    if (outcome.kind !== "scanned") return;
    assert.equal(outcome.result.verdict, "could-not-run");
    assert.equal(outcome.result.exitCode, 2);
    assert.match(outcome.result.errorMessage ?? "", /No workspace packages/);
  });

  it("rejects zip-slip without spawning execFile", async () => {
    let spawned = false;
    const zip = await zipBuffer({
      "package.json": "{}",
      "../outside.txt": "nope",
    });
    const inst = adapter(async () => {
      spawned = true;
      return { stdout: "", stderr: "" };
    });

    const outcome = await inst.scanZip({ zip, projectName: "Demo" });
    assert.equal(spawned, false);
    assert.equal(outcome.kind, "rejected");
    if (outcome.kind !== "rejected") return;
    assert.equal(outcome.reason, "zip-slip");
  });

  it("rejects a duplicate-entry zip explicitly, not as could-not-run", async () => {
    // A duplicate normalized entry name is a crafted archive trying to
    // overwrite an earlier entry. It must reach the route as kind:"rejected"
    // (HTTP 400), not kind:"scanned"/could-not-run (HTTP 200) -- otherwise a
    // deliberate attack is reported as a transient scan failure.
    let spawned = false;
    const zip = new JSZip();
    zip.file("a.txt", "first");
    zip.file("a.txt/", "second");
    const buf = Buffer.from(await zip.generateAsync({ type: "uint8array" }));
    const inst = adapter(async () => {
      spawned = true;
      return { stdout: "", stderr: "" };
    });

    const outcome = await inst.scanZip({ zip: buf, projectName: "Demo" });
    assert.equal(spawned, false);
    assert.equal(outcome.kind, "rejected");
    if (outcome.kind !== "rejected") return;
    assert.equal(outcome.reason, "duplicate-zip-entry");
  });

  it("surfaces an empty zip as could-not-run without spawning", async () => {
    let spawned = false;
    const zip = await zipBuffer({});
    const inst = adapter(async () => {
      spawned = true;
      return { stdout: "", stderr: "" };
    });

    const outcome = await inst.scanZip({ zip, projectName: "Demo" });
    assert.equal(spawned, false);
    assert.equal(outcome.kind, "scanned");
    if (outcome.kind !== "scanned") return;
    assert.equal(outcome.result.verdict, "could-not-run");
    assert.match(outcome.result.errorMessage ?? "", /empty/i);
  });

  it("removes the staged directory once the run finishes", async () => {
    let staged = "";
    const zip = await zipBuffer({ "package.json": "{}" });
    const inst = adapter(async (_f, args) => {
      staged = args[args.indexOf("--root") + 1];
      return { stdout: "", stderr: "" };
    });

    await inst.scanZip({ zip, projectName: "Demo" });

    assert.ok(
      staged.startsWith(path.join(scanWorkspaceBaseDir(), "hexagen-scan-")),
    );
    await assert.rejects(() => readdir(staged), /ENOENT/);
  });

  it("caps execFile below the 60s route deadline", async () => {
    let timeout = 0;
    const zip = await zipBuffer({ "package.json": "{}" });
    const inst = adapter(async (_f, _a, opts) => {
      timeout = opts.timeout;
      return { stdout: "", stderr: "" };
    });

    await inst.scanZip({ zip, projectName: "Demo" });

    assert.equal(timeout, SCAN_TIMEOUT_MS);
    assert.ok(timeout < 60_000);
  });

  it("clips a file-backed scan report instead of returning it whole", async () => {
    const zip = await zipBuffer({ "package.json": "{}" });
    const inst = adapter(async (_f, args) => {
      const root = args[args.indexOf("--root") + 1];
      await mkdir(path.join(root, ".architecture"), { recursive: true });
      await writeFile(
        path.join(root, ".architecture", "HEXAGEN-SCAN-REPORT.md"),
        "R".repeat(MAX_SCAN_REPORT_CHARS + 4_000),
      );
      return { stdout: RESULT_LINE, stderr: "" };
    });

    const outcome = await inst.scanZip({ zip, projectName: "Demo" });
    assert.equal(outcome.kind, "scanned");
    if (outcome.kind !== "scanned") return;
    const report = outcome.result.reportMarkdown ?? "";
    assert.ok(report.length <= MAX_SCAN_REPORT_CHARS + 2);
    assert.match(report, /…$/);
  });

  it("clips reportMarkdown supplied in CLI JSON stdout", async () => {
    const zip = await zipBuffer({ "package.json": "{}" });
    const inst = adapter(async () => ({
      stdout: JSON.stringify({
        schemaVersion: "1.0.0",
        reportMarkdown: "J".repeat(MAX_SCAN_REPORT_CHARS + 2_000),
      }),
      stderr: "",
    }));

    const outcome = await inst.scanZip({ zip, projectName: "Demo" });
    assert.equal(outcome.kind, "scanned");
    if (outcome.kind !== "scanned") return;
    const report = outcome.result.reportMarkdown ?? "";
    assert.ok(report.length <= MAX_SCAN_REPORT_CHARS + 2);
    assert.match(report, /…$/);
  });

  it("clips a could-not-run stderr payload", async () => {
    const zip = await zipBuffer({ "package.json": "{}" });
    const inst = adapter(async () => {
      throw execFailure(2, "E".repeat(MAX_SCAN_ERROR_CHARS + 2_000));
    });

    const outcome = await inst.scanZip({ zip, projectName: "Demo" });
    assert.equal(outcome.kind, "scanned");
    if (outcome.kind !== "scanned") return;
    const message = outcome.result.errorMessage ?? "";
    assert.ok(message.length <= MAX_SCAN_ERROR_CHARS + 2);
    assert.match(message, /…$/);
  });

  describe("names the project folder, not the working folder", () => {
    const LINT = `${ROOT}/node_modules/.bin/hexagen-lint`;

    async function scan(
      run: (dir: string) => Promise<{ stdout: string; stderr: string }>,
    ) {
      const zip = await zipBuffer({ "package.json": "{}" });
      let dir = "";
      const inst = adapter(async (_f, args) => {
        dir = args[args.indexOf("--root") + 1];
        return run(dir);
      });
      const outcome = await inst.scanZip({ zip, projectName: "Demo" });
      assert.equal(outcome.kind, "scanned");
      if (outcome.kind !== "scanned") throw new Error("not scanned");
      const sent = JSON.stringify(outcome.result);
      const workingFolder = path.basename(path.dirname(dir));
      assert.match(workingFolder, /^hexagen-scan-/);
      assert.equal(sent.includes(workingFolder), false, sent);
      assert.equal(sent.includes(scanWorkspaceBaseDir()), false, sent);
      assert.equal(sent.includes(ROOT), false, sent);
      return outcome.result;
    }

    it("in every field of the CLI's envelope", async () => {
      const result = await scan(async (dir) => ({
        stdout: JSON.stringify({
          schemaVersion: "1.0.0",
          layout: `# ${dir}/package.json\n`,
          reportMarkdown: `Workspace: ${dir}\nCommand failed: ${LINT} --json`,
          error: `no layers in ${dir}`,
        }),
        stderr: "",
      }));
      assert.equal(result.layoutExcerpt, "# ./package.json\n");
      assert.equal(
        result.reportMarkdown,
        "Workspace: .\nCommand failed: ./node_modules/.bin/hexagen-lint --json",
      );
      assert.equal(result.errorMessage, "no layers in .");
    });

    it("in the output of a CLI that failed", async () => {
      for (const stream of ["stderr", "stdout"]) {
        const result = await scan(async (dir) => {
          const text = `cannot read ${dir}/a.ts, started by ${LINT}\n`;
          throw execFailure(
            2,
            stream === "stderr" ? text : "",
            stream === "stdout" ? text : "",
          );
        });
        assert.equal(
          result.errorMessage,
          "cannot read ./a.ts, started by ./node_modules/.bin/hexagen-lint",
        );
      }
    });

    it("where the limit would cut the folder in two", async () => {
      const before = MAX_SCAN_REPORT_CHARS - 12;
      const inEnvelope = await scan(async (dir) => ({
        stdout: JSON.stringify({
          schemaVersion: "1.0.0",
          reportMarkdown: "R".repeat(before) + ` ${dir}`,
        }),
        stderr: "",
      }));
      assert.equal(inEnvelope.reportMarkdown, `${"R".repeat(before)} .`);

      const inFile = await scan(async (dir) => {
        await writeFile(
          path.join(dir, "hexagen-report.md"),
          "R".repeat(before) + ` ${dir}/a.ts`,
        );
        return { stdout: RESULT_LINE, stderr: "" };
      });
      assert.equal(inFile.reportMarkdown, `${"R".repeat(before)} \n…`);
    });
  });

  it("rejects an over-limit archive without spawning execFile", async () => {
    let spawned = false;
    const zip = await zipBuffer({ a: "1", b: "2", c: "3" });
    const inst = adapter(async () => {
      spawned = true;
      return { stdout: "", stderr: "" };
    });

    const outcome = await inst.scanZip({
      zip,
      projectName: "Demo",
      unpackLimits: {
        ...DEFAULT_ZIP_UNPACK_LIMITS,
        maxEntries: 1,
        maxEntryBytes: 1024,
        maxUncompressedBytes: 1024,
      },
    });
    assert.equal(spawned, false);
    assert.equal(outcome.kind, "rejected");
    if (outcome.kind !== "rejected") return;
    assert.equal(outcome.reason, "zip-too-large");
  });

  it("reports a missing binary as could-not-run without spawning", async () => {
    let spawned = false;
    const zip = await zipBuffer({ "package.json": "{}" });
    const inst = new LocalScanRunner(
      ROOT,
      async () => {
        spawned = true;
        return { stdout: "", stderr: "" };
      },
      () => null,
      NODE,
    );

    const outcome = await inst.scanZip({ zip, projectName: "Demo" });
    assert.equal(spawned, false);
    assert.equal(outcome.kind, "scanned");
    if (outcome.kind !== "scanned") return;
    assert.equal(outcome.result.verdict, "could-not-run");
    assert.match(outcome.result.errorMessage ?? "", /not found/i);
  });
});

describe("scan envelope (BF-0.1) — consumer side", () => {
  // The other half of the dual-suite contract: BF-0.0's schema is only useful
  // if BOTH sides assert against the same shape. The producer test lives in
  // packages/sync; this is the consumer's.
  const envelope = {
    schemaVersion: "1.0.0",
    layout: "contexts:\n  billing:\n    root: packages/billing\n",
    filesScanned: null,
    reportMarkdown: "# Scan Report\n\nAll good.",
    error: null,
  };

  it("reads the envelope from the LAST stdout line, after human output", async () => {
    // Human next-steps precede it, exactly as the real CLI prints them. The
    // previous implementation required stdout to *start* with `{`, so this
    // branch never fired against the real CLI at all.
    const zip = await zipBuffer({ "package.json": "{}" });
    const inst = adapter(async () => ({
      stdout: [
        "Wrote .architecture/layout.yaml",
        "Architecture is compliant.",
        JSON.stringify(envelope),
      ].join("\n"),
      stderr: "",
    }));

    const outcome = await inst.scanZip({ zip, projectName: "Demo" });
    assert.equal(outcome.kind, "scanned");
    if (outcome.kind !== "scanned") return;
    assert.match(outcome.result.layoutExcerpt ?? "", /contexts:/);
    assert.match(outcome.result.reportMarkdown ?? "", /Scan Report/);
  });

  it("surfaces the envelope's error on the failure path", async () => {
    const zip = await zipBuffer({ "package.json": "{}" });
    const inst = adapter(async () => {
      throw execFailure(
        2,
        "",
        JSON.stringify({ ...envelope, error: "Refusing to write." }),
      );
    });

    const outcome = await inst.scanZip({ zip, projectName: "Demo" });
    assert.equal(outcome.kind, "scanned");
    if (outcome.kind !== "scanned") return;
    assert.equal(outcome.result.verdict, "could-not-run");
    assert.match(outcome.result.errorMessage ?? "", /Refusing to write/);
  });

  /**
   * Runs the adapter over a CLI that leaves a layout and a report beside its
   * output, so a fallback would show in the result.
   */
  async function scan(
    stdout: string,
    exitCode = 0,
    stderr = "Files scanned: 7",
  ) {
    const zip = await zipBuffer({ "package.json": "{}" });
    const inst = adapter(async (_f, args) => {
      const root = args[args.indexOf("--root") + 1];
      await mkdir(path.join(root, ".architecture"), { recursive: true });
      await writeFile(
        path.join(root, ".architecture", "layout.yaml"),
        "contexts: {}\n",
      );
      await writeFile(path.join(root, "hexagen-report.md"), "# From a file");
      if (exitCode !== 0) {
        throw execFailure(exitCode, stderr, stdout);
      }
      return { stdout, stderr };
    });
    const outcome = await inst.scanZip({ zip, projectName: "Demo" });
    assert.equal(outcome.kind, "scanned");
    if (outcome.kind !== "scanned") throw new Error("not scanned");
    return outcome.result;
  }

  it("shows the shared fixture as it is", async () => {
    const text = await readFile(
      path.join(
        resolveInstallationRoot(),
        "packages/shared/__tests__/fixtures/scan-envelope.v1.json",
      ),
      "utf8",
    );
    const fixture = JSON.parse(text);
    const line = JSON.stringify({ ...fixture, addedLater: { a: 1 } });
    assert.deepEqual(await scan(`next steps\n${line}\n`), {
      verdict: "pass",
      exitCode: 0,
      projectName: "Demo",
      layoutExcerpt: fixture.layout,
      filesScanned: fixture.filesScanned,
      reportMarkdown: fixture.reportMarkdown,
      errorMessage: null,
      // The upload route leaves these two out of its answer.
      layoutTooLarge: false,
      findings: null,
    });
  });

  const line = (overrides: Record<string, unknown>) =>
    JSON.stringify({ ...envelope, ...overrides });
  const unreadable: Array<[string, string]> = [
    ["no version", line({ schemaVersion: undefined })],
    ["another major", line({ schemaVersion: "2.0.0" })],
    ["a version that is no text", line({ schemaVersion: 1 })],
    ["a layout that is no text", line({ layout: { contexts: {} } })],
    ["a count that is no number", line({ filesScanned: "7" })],
    ["a negative count", line({ filesScanned: -1 })],
    ["a count that is no integer", line({ filesScanned: 1.5 })],
    ["a report that is no text", line({ reportMarkdown: ["# x"] })],
    ["an error that is no text", line({ error: { message: "x" } })],
    ["a cut-off line", line({}).slice(0, -10)],
    ["no result line", "Architecture is compliant."],
  ];
  it.each(unreadable)(
    "never calls a result it cannot read a pass: %s",
    async (_, stdout) => {
      for (const exitCode of [0, 1]) {
        const result = await scan(`next steps\n${stdout}\n`, exitCode);
        assert.deepEqual(result, {
          verdict: "could-not-run",
          exitCode,
          projectName: "Demo",
          layoutExcerpt: null,
          filesScanned: null,
          reportMarkdown: null,
          errorMessage:
            "hexagen scan finished, but its result could not be read. This does not say whether the project passes.",
        });
      }
    },
  );

  it("keeps the CLI's own words when it failed and its result is unreadable", async () => {
    const result = await scan("{ cut", 2, "Refusing to write.\n");
    assert.equal(result.verdict, "could-not-run");
    assert.equal(result.exitCode, 2);
    assert.equal(result.errorMessage, "Refusing to write.");
  });

  it("reads the files beside a result line that leaves them out", async () => {
    const result = await scan(`${RESULT_LINE}\n`);
    assert.equal(result.verdict, "pass");
    assert.equal(result.layoutExcerpt, "contexts: {}\n");
    assert.equal(result.reportMarkdown, "# From a file");
    assert.equal(result.filesScanned, 7);
  });
});
