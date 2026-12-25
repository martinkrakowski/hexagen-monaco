import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";

import type { PersistenceDomainRegistryPort } from "@hexagen/shared";
import {
  EditorWorkspaceMigrationStep,
  type EditorWorkspaceMigrationTarget,
} from "../../../src/infrastructure/migration/editor-workspace-migration-step.js";
import {
  MigrationOrchestrator,
  type MigrationStep,
} from "../../../src/infrastructure/migration/migration-orchestrator.js";

const STATUS_KEY = "hexagen:migration:status";
const denied = (): never => {
  throw new Error("SecurityError");
};

let store: Map<string, string>;
let storage: Record<"getItem" | "setItem" | "removeItem" | "key", unknown> & {
  length: number;
};

beforeEach(() => {
  store = new Map();
  storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", storage);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function step(id: string, onMigrate: () => void = () => {}) {
  const migrate = vi.fn(async () => {
    onMigrate();
    return { success: true, recordsMigrated: 1, errors: [] };
  });
  return {
    id,
    description: id,
    migrate,
    verify: async () => true,
  } satisfies MigrationStep;
}

describe("MigrationOrchestrator when storage is refused", () => {
  it("runs no step and reports none complete when the status cannot be read", async () => {
    storage.getItem = denied;
    const only = step("a");
    const orchestrator = new MigrationOrchestrator([only]);

    const results = await orchestrator.runPending();

    assert.equal(only.migrate.mock.calls.length, 0);
    assert.deepEqual(
      results.map((result) => result.success),
      [false],
    );
    assert.equal(orchestrator.isComplete("a"), false);
    assert.deepEqual(orchestrator.getStatus().pendingSteps, ["a"]);
  });

  it("leaves a step pending when its completion cannot be stored", async () => {
    storage.setItem = denied;
    const first = step("a");
    const second = step("b");
    const orchestrator = new MigrationOrchestrator([first, second]);

    const results = await orchestrator.runPending();

    // The failed write does not stop the later step either.
    assert.equal(results.length, 2);
    assert.equal(second.migrate.mock.calls.length, 1);
    assert.equal(orchestrator.isComplete("a"), false);
    assert.equal(orchestrator.isComplete("b"), false);
  });

  it("does not replace a status that became unreadable during the run", async () => {
    const before = JSON.stringify({ completedSteps: ["a"], lastRunAt: 1 });
    store.set(STATUS_KEY, before);
    const orchestrator = new MigrationOrchestrator([
      step("a"),
      step("b", () => {
        storage.getItem = denied;
      }),
    ]);

    await orchestrator.runPending();

    assert.equal(store.get(STATUS_KEY), before);
  });
});

describe("EditorWorkspaceMigrationStep when storage is refused", () => {
  const registry = {
    isMigrated: async () => ({ success: true, value: true }),
    markMigrated: async () => ({ success: true, value: undefined }),
    getAllDomains: () => [],
  } as unknown as PersistenceDomainRegistryPort;

  it("is not verified, and does not stop the run", async () => {
    store.set("hexagen-editor-workspace-1", "{}");
    storage.key = denied;
    const workspace = new EditorWorkspaceMigrationStep(
      {} as EditorWorkspaceMigrationTarget,
      registry,
    );
    assert.equal(await workspace.verify(), false);

    const later = step("later");
    const orchestrator = new MigrationOrchestrator([workspace, later]);
    await orchestrator.runPending();

    assert.equal(orchestrator.isComplete(workspace.id), false);
    assert.equal(orchestrator.isComplete("later"), true);
  });
});
