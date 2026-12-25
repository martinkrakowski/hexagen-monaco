import { describe, it, beforeEach, afterEach, vi } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { SyncEngineAdapter } from "../../../src/infrastructure/adapters/sync-engine.adapter.js";

// A stand-in for the installed linter: it reports one violation.
const { toolLinterCommand } = vi.hoisted(() => ({
  toolLinterCommand: vi.fn(() => ({
    file: process.execPath,
    args: ["-e", "console.error('a violation'); process.exit(1)"],
  })),
}));

vi.mock("@hexagen/sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hexagen/sync")>()),
  toolLinterCommand,
}));

const ADAPTER_DIR = fileURLToPath(
  new URL("../../../src/infrastructure/adapters", import.meta.url),
);

describe("SyncEngineAdapter", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-mcp-test-"));
    const archDir = path.join(tmpDir, ".architecture");
    await fs.mkdir(archDir, { recursive: true });
    await fs.writeFile(
      path.join(archDir, "manifest.yaml"),
      "bounded_contexts: []\n",
      "utf-8",
    );
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe("getLinterReport", () => {
    it("returns success with violations when the linter exits 1", async () => {
      const adapter = new SyncEngineAdapter(tmpDir);
      const result = await adapter.getLinterReport();
      assert.ok(result.success);
      assert.equal(result.value.isCompliant, false);
      assert.deepEqual(
        result.value.violations.map((v) => v.message),
        ["a violation"],
      );
      assert.deepEqual(toolLinterCommand.mock.lastCall, [
        tmpDir,
        [],
        ADAPTER_DIR,
      ]);
    });

    it("returns error when workspace root does not exist", async () => {
      const adapter = new SyncEngineAdapter("/nonexistent/path");
      const result = await adapter.getLinterReport();
      assert.equal(result.success, false);
    });
  });

  describe("getArchitectureGraph", () => {
    it("returns empty graph for manifest with no contexts", async () => {
      const adapter = new SyncEngineAdapter(tmpDir);
      const result = await adapter.getArchitectureGraph();
      assert.equal(result.success, true);
      if (result.success) {
        assert.deepEqual(result.value.nodes, []);
        assert.deepEqual(result.value.edges, []);
      }
    });

    it("returns error when manifest is missing", async () => {
      const noManifestDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "hexagen-mcp-nomanifest-"),
      );
      const adapter = new SyncEngineAdapter(noManifestDir);
      const result = await adapter.getArchitectureGraph();
      assert.equal(result.success, false);
      if (!result.success) {
        assert.ok(result.error instanceof Error);
      }
      await fs.rm(noManifestDir, { recursive: true, force: true });
    });
  });

  describe("deleteCreatedFiles", () => {
    it("deletes workspace-relative files created by scaffolding", async () => {
      const adapter = new SyncEngineAdapter(tmpDir);
      const created = await adapter.createPort({
        domainName: "billing",
        portName: "PayPort",
        type: "outbound",
      });
      assert.equal(created.success, true);
      if (!created.success) return;
      const abs = path.join(tmpDir, created.value.fileCreated);
      await fs.access(abs);
      const deleted = await adapter.deleteCreatedFiles([
        created.value.fileCreated,
      ]);
      assert.equal(deleted.success, true);
      if (deleted.success) {
        assert.deepEqual(deleted.value.deleted, [created.value.fileCreated]);
      }
      await assert.rejects(fs.access(abs), { code: "ENOENT" });
    });

    it("treats a missing file as already compensated", async () => {
      const adapter = new SyncEngineAdapter(tmpDir);
      const result = await adapter.deleteCreatedFiles(["gone.ts"]);
      assert.equal(result.success, true);
      if (result.success) {
        assert.deepEqual(result.value.deleted, []);
      }
    });

    it("refuses a symlink that points outside the workspace", async () => {
      const adapter = new SyncEngineAdapter(tmpDir);
      const outsideDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "hexagen-mcp-outside-"),
      );
      const outsideFile = path.join(outsideDir, "generated.ts");
      await fs.writeFile(outsideFile, "secret\n", "utf-8");
      await fs.symlink(outsideDir, path.join(tmpDir, "link"));
      const result = await adapter.deleteCreatedFiles(["link/generated.ts"]);
      assert.equal(result.success, false);
      if (!result.success) {
        assert.ok(result.error instanceof Error);
        assert.match(result.error.message, /outside workspace/);
      }
      assert.equal(await fs.readFile(outsideFile, "utf-8"), "secret\n");
      await fs.rm(outsideDir, { recursive: true, force: true });
    });

    it("refuses a path that escapes the workspace", async () => {
      const adapter = new SyncEngineAdapter(tmpDir);
      const outside = path.join(tmpDir, "..", "escape-hexagen.txt");
      await fs.writeFile(outside, "keep\n", "utf-8");
      const result = await adapter.deleteCreatedFiles([
        "../escape-hexagen.txt",
      ]);
      assert.equal(result.success, false);
      if (!result.success) {
        assert.ok(result.error instanceof Error);
        assert.match(result.error.message, /outside workspace/);
      }
      const kept = await fs.readFile(outside, "utf-8");
      assert.equal(kept, "keep\n");
      await fs.rm(outside, { force: true });
    });
  });
});
