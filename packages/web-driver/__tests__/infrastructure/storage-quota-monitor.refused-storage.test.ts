import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";

import { createStorageQuotaMonitor } from "../../src/infrastructure/storage-quota-monitor.js";

const denied = (): never => {
  throw new Error("SecurityError");
};
const OLD = JSON.stringify({ updatedAt: 1 });

let store: Map<string, string>;

/** A working store, with the named members replaced. */
function stubStorage(overrides: Partial<Storage> = {}) {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    removeItem: (key: string) => void store.delete(key),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    ...overrides,
  });
}

beforeEach(() => {
  store = new Map();
  vi.stubGlobal("window", { addEventListener: vi.fn() });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("storage quota monitor when storage is refused", () => {
  it("reports nothing used, and the same status object each time", () => {
    store.set("a", "b");
    stubStorage({ getItem: denied });
    const monitor = createStorageQuotaMonitor();

    assert.equal(monitor.getStatus().usedBytes, 0);
    assert.equal(monitor.getStatus(), monitor.getStatus());
  });

  it("lists no saved projects", () => {
    stubStorage({ getItem: denied });
    assert.deepEqual(createStorageQuotaMonitor().getLruSavedProjectIds(), []);
  });

  it("trims nothing it could not read", () => {
    store.set("hexagen-editor-workspace-1", OLD);
    store.set("hexagen-editor-workspace-2", OLD);
    stubStorage({
      getItem: (key: string) =>
        key.endsWith("-2") ? denied() : (store.get(key) ?? null),
    });

    assert.equal(createStorageQuotaMonitor().trimOldWorkspaceSessions(), 1);
    assert.deepEqual([...store.keys()], ["hexagen-editor-workspace-2"]);
  });

  it("counts only the sessions it really removed", () => {
    store.set("hexagen-editor-workspace-1", OLD);
    store.set("hexagen-editor-workspace-2", OLD);
    stubStorage({
      removeItem: (key: string) =>
        key.endsWith("-1") ? denied() : void store.delete(key),
    });

    assert.equal(createStorageQuotaMonitor().trimOldWorkspaceSessions(), 1);
    assert.deepEqual([...store.keys()], ["hexagen-editor-workspace-1"]);
  });
});
