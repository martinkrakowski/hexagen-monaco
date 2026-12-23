import { describe, it, beforeEach, afterEach } from "vitest";
import assert from "node:assert";
import {
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FileSystemReportAdapter } from "../../../src/infrastructure/adapters/file-system-report.adapter.js";
import { createFeatureId } from "../../../src/domain/value-objects/feature-id.js";
import { createTimestamp } from "../../../src/domain/value-objects/timestamp.js";
import { createReportManifest } from "../../../src/domain/value-objects/report-manifest.js";
import { createFeatureReport } from "../../../src/domain/model/feature-report/feature-report.js";
import {
  DamagedFeatureReportError,
  FeatureReportExistsError,
  type FeatureReport,
} from "../../../src/domain/index.js";

let tempDir: string;

describe("FileSystemReportAdapter", () => {
  beforeEach(async () => {
    tempDir = join(tmpdir(), `report-adapter-test-${Date.now()}`);
    await mkdir(tempDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  describe("save", () => {
    it("writes manifest.json to correct path", async () => {
      const adapter = new FileSystemReportAdapter();
      const id = createFeatureId("my-feature");
      const now = createTimestamp(1000);
      const manifest = createReportManifest(id, "01-blueprint", now);
      const report = createFeatureReport(id, "01-blueprint", manifest, now);
      const result = await adapter.save(report, tempDir);
      assert.strictEqual(result.success, true);
      const manifestContent = await readFile(
        join(tempDir, ".reports", "my-feature", "manifest.json"),
        "utf-8",
      );
      const parsed = JSON.parse(manifestContent) as FeatureReport;
      assert.strictEqual(parsed.currentPhase, "01-blueprint");
    });
  });

  describe("load", () => {
    it("reads existing manifest.json", async () => {
      const adapter = new FileSystemReportAdapter();
      const id = createFeatureId("my-feature");
      const now = createTimestamp(1000);
      const manifest = createReportManifest(id, "01-blueprint", now);
      const report = createFeatureReport(id, "01-blueprint", manifest, now);
      await adapter.save(report, tempDir);
      const result = await adapter.load(id, tempDir);
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.ok(result.value !== null);
        assert.strictEqual(result.value!.currentPhase, "01-blueprint");
      }
    });

    it("returns null when manifest does not exist", async () => {
      const adapter = new FileSystemReportAdapter();
      const id = createFeatureId("nonexistent");
      const result = await adapter.load(id, tempDir);
      assert.strictEqual(result.success, true);
      if (result.success) {
        assert.strictEqual(result.value, null);
      }
    });
  });

  describe("appendPhaseReport", () => {
    it("creates phase directory and file", async () => {
      const adapter = new FileSystemReportAdapter();
      const id = createFeatureId("my-feature");
      const result = await adapter.appendPhaseReport(
        id,
        "01-blueprint",
        "# Blueprint Report\n",
        tempDir,
      );
      assert.strictEqual(result.success, true);
      const content = await readFile(
        join(tempDir, ".reports", "my-feature", "01-blueprint", "report.md"),
        "utf-8",
      );
      assert.strictEqual(content, "# Blueprint Report\n");
    });

    it("appends to existing file", async () => {
      const adapter = new FileSystemReportAdapter();
      const id = createFeatureId("my-feature");
      await adapter.appendPhaseReport(id, "01-blueprint", "first\n", tempDir);
      await adapter.appendPhaseReport(id, "01-blueprint", "second\n", tempDir);
      const content = await readFile(
        join(tempDir, ".reports", "my-feature", "01-blueprint", "report.md"),
        "utf-8",
      );
      assert.strictEqual(content, "first\nsecond\n");
    });
  });

  describe("create", () => {
    const reportAt = (ms: number): FeatureReport => {
      const id = createFeatureId("my-feature");
      const now = createTimestamp(ms);
      return createFeatureReport(
        id,
        "01-blueprint",
        createReportManifest(id, "01-blueprint", now),
        now,
      );
    };
    const manifestPath = () =>
      join(tempDir, ".reports", "my-feature", "manifest.json");

    it("keeps the first manifest when a feature is started twice", async () => {
      const adapter = new FileSystemReportAdapter();
      await adapter.create(reportAt(1000), tempDir);
      const first = await readFile(manifestPath(), "utf-8");
      const second = await adapter.create(reportAt(2000), tempDir);
      assert.ok(!second.success);
      assert.ok(second.error instanceof FeatureReportExistsError);
      assert.strictEqual(await readFile(manifestPath(), "utf-8"), first);
    });

    it.each([
      ["not JSON", "{"],
      ["null", "null"],
      ["an empty object", "{}"],
      [
        "an unknown phase",
        JSON.stringify({ ...reportAt(1000), currentPhase: "x" }),
      ],
    ])("reports a manifest that is %s as an error", async (_name, text) => {
      const adapter = new FileSystemReportAdapter();
      await adapter.create(reportAt(1000), tempDir);
      await writeFile(manifestPath(), text, "utf-8");
      const result = await adapter.load(createFeatureId("my-feature"), tempDir);
      assert.ok(!result.success);
      assert.ok(result.error instanceof DamagedFeatureReportError);
    });
  });

  describe("links", () => {
    const id = createFeatureId("my-feature");

    it.each([
      ["the reports folder", [".reports"]],
      ["the feature folder", [".reports", "my-feature"]],
      ["the phase folder", [".reports", "my-feature", "01-blueprint"]],
    ])("refuses %s as a link and writes nothing outside", async (_n, at) => {
      const adapter = new FileSystemReportAdapter();
      const root = join(tempDir, "root");
      const outside = join(tempDir, "outside");
      await mkdir(join(root, ...at.slice(0, -1)), { recursive: true });
      await mkdir(outside);
      await symlink(outside, join(root, ...at));
      const appended = await adapter.appendPhaseReport(
        id,
        "01-blueprint",
        "text",
        root,
      );
      assert.strictEqual(appended.success, false);
      assert.deepStrictEqual(await readdir(outside), []);
    });

    it("refuses a report file that is a link", async () => {
      const adapter = new FileSystemReportAdapter();
      const dir = join(tempDir, ".reports", "my-feature", "01-blueprint");
      const outside = join(tempDir, "outside.md");
      await mkdir(dir, { recursive: true });
      await writeFile(outside, "kept", "utf-8");
      await symlink(outside, join(dir, "report.md"));
      const appended = await adapter.appendPhaseReport(
        id,
        "01-blueprint",
        "text",
        tempDir,
      );
      assert.strictEqual(appended.success, false);
      assert.strictEqual(await readFile(outside, "utf-8"), "kept");
    });
  });
});
