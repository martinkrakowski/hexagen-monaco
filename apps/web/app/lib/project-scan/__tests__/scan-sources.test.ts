/**
 * The two sources of {@link LocalScanRunner} against each other. Only the
 * subprocess and the clone are faked; both write the same project.
 */
import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { LocalScanRunner } from "../local-scan-runner.adapter";
import type { ScanOutcome, ScanSource } from "../scan-runner.port";

const FILE = "packages/orders/src/domain/order.ts";

vi.mock("../clone", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../clone")>()),
  createCloneWorkspace: async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "scan-sources-"));
    return {
      ok: true,
      workspace: {
        repoDir: path.join(dir, "repo"),
        cleanup: () => rm(dir, { recursive: true, force: true }),
      },
    };
  },
  cloneRepository: async (input: { workspace: { repoDir: string } }) => {
    const target = path.join(input.workspace.repoDir, FILE);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "export {};\n");
    return { ok: true, durationMs: 1 };
  },
}));

async function sources(): Promise<ScanSource[]> {
  const zip = new JSZip();
  zip.file(FILE, "export {};\n");
  return [
    {
      kind: "zip",
      bytes: Buffer.from(await zip.generateAsync({ type: "uint8array" })),
    },
    {
      kind: "repository",
      reference: { owner: "acme", repo: "demo", ref: "main" },
    },
  ];
}

/** Runs both sources over a CLI that prints `envelope` and exits 0. */
async function runBoth(envelope: (folder: string) => unknown) {
  const runner = new LocalScanRunner(
    "/repo/root",
    async (_file, _args, { cwd }) => ({
      stdout: `next steps\n${JSON.stringify(envelope(cwd))}\n`,
      stderr: "",
    }),
    () => "/repo/root/cli.js",
  );
  const outcomes: ScanOutcome[] = [];
  for (const source of await sources()) {
    outcomes.push(await runner.run({ source, projectName: "Demo" }));
  }
  return outcomes.map((outcome) => {
    assert.equal(outcome.kind, "scanned");
    return outcome as Extract<ScanOutcome, { kind: "scanned" }>;
  });
}

describe("LocalScanRunner sources", () => {
  it("gives the same findings for a zip and for a repository", async () => {
    const [zip, repository] = await runBoth((folder) => ({
      schemaVersion: "1.0.0",
      findings: {
        collected: true,
        fresh: [
          {
            rule: "domain-import",
            file: FILE,
            specifier: "node:fs",
            message: `found in ${folder}/${FILE}`,
          },
        ],
        baselined: [],
        stale: [],
        expired: [],
      },
    }));

    assert.equal(zip.result.findings?.fresh[0]?.message, `found in ${FILE}`);
    assert.deepEqual(repository.result.findings, zip.result.findings);
  });

  it("cannot run on either source when the result does not fit the schema", async () => {
    for (const outcome of await runBoth(() => ({ schemaVersion: "9.0.0" }))) {
      assert.equal(outcome.result.verdict, "could-not-run");
      assert.equal(outcome.failure?.code, "scan_could_not_run");
    }
  });
});
