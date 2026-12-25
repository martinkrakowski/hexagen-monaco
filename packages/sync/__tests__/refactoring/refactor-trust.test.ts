import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const calls = vi.hoisted(() => ({
  requireCleanTree: vi.fn(),
  execute: vi.fn(),
}));

vi.mock("../../src/manifest-service.js", () => ({
  loadManifest: async () => ({ success: true, value: {} }),
}));
vi.mock("../../src/refactoring/impact-analyzer.js", () => ({
  ImpactAnalyzer: class {
    async analyze() {
      return {
        success: true,
        value: { filesToModify: [], crossPackageDeps: [], warnings: [] },
      };
    }
  },
}));
vi.mock("../../src/refactoring/git-operations.js", () => ({
  requireCleanTree: calls.requireCleanTree,
}));
vi.mock("../../src/refactoring/safe-refactoring-orchestrator.js", () => ({
  SafeRefactoringOrchestrator: class {
    executeWithValidation = calls.execute;
  },
}));

import { runRefactoring } from "../../src/commands/arch/refactor-shared.js";

const REQUEST = {
  type: "rename-port" as const,
  target: "OldThingPort",
  newName: "NewThingPort",
};

describe("runRefactoring — --trust", () => {
  beforeEach(() => {
    calls.requireCleanTree.mockClear();
    calls.execute.mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not apply a rename unless --trust is set", async () => {
    for (const options of [{}, { trust: false }, { skipValidation: true }]) {
      await expect(runRefactoring(REQUEST, options)).rejects.toThrow("--trust");
    }

    expect(calls.requireCleanTree).not.toHaveBeenCalled();
    expect(calls.execute).not.toHaveBeenCalled();
  });

  it("previews with --dry-run without --trust", async () => {
    await runRefactoring(REQUEST, { dryRun: true });

    expect(calls.execute).not.toHaveBeenCalled();
  });
});
