import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";

import type {
  PersistedEditorWorkspace,
  PersistenceDomainRegistryPort,
  PersistenceError,
  Result,
} from "@hexagen/shared";
import {
  EditorWorkspaceMigrationStep,
  type EditorWorkspaceMigrationTarget,
} from "../../../src/infrastructure/migration/editor-workspace-migration-step.js";

const PREFIX = "hexagen-editor-workspace-";
const failure: Result<never, PersistenceError> = {
  success: false,
  error: { kind: "Unknown", message: "refused" },
};

function workspace(
  sessionId: string,
  updatedAt: number,
  content = `${sessionId}@${updatedAt}`,
): PersistedEditorWorkspace {
  return {
    schemaVersion: 1,
    sessionId,
    updatedAt,
    selectedFileId: "a.ts",
    files: { "a.ts": { content, isNew: false, dirty: true, updatedAt } },
  };
}

/** In-memory IndexedDB side; values are cloned as IndexedDB does. */
class FakePort implements EditorWorkspaceMigrationTarget {
  records = new Map<string, unknown>();
  saves: string[] = [];
  failLoad = new Set<string>();
  failSave = new Set<string>();
  dropSave = new Set<string>();

  async saveWorkspace(id: string, value: PersistedEditorWorkspace) {
    this.saves.push(id);
    if (this.failSave.has(id)) return failure;
    if (!this.dropSave.has(id)) this.records.set(id, structuredClone(value));
    return { success: true as const, value: undefined };
  }

  async loadStoredWorkspace(id: string) {
    if (this.failLoad.has(id)) return failure;
    const value = structuredClone(this.records.get(id));
    return { success: true as const, value };
  }

  /** Hides a value of another schema version, as the real adapter does. */
  async loadWorkspace(id: string) {
    const stored = await this.loadStoredWorkspace(id);
    if (!stored.success) return stored;
    const value = stored.value as PersistedEditorWorkspace | null | undefined;
    return {
      success: true as const,
      value: value?.schemaVersion === 1 ? value : null,
    };
  }

  async clearWorkspace(id: string) {
    this.records.delete(id);
    return { success: true as const, value: undefined };
  }
}

let old: Map<string, string>;
let refuseRemove: Set<string>;
let port: FakePort;
let migratedMark: boolean;

const registry = {
  isMigrated: async () => ({ success: true, value: migratedMark }),
  markMigrated: async () => {
    migratedMark = true;
    return { success: true, value: undefined };
  },
} as unknown as PersistenceDomainRegistryPort;

/** One web start: a new step object over the same stored data. */
const start = () => new EditorWorkspaceMigrationStep(port, registry).migrate();
const putOld = (id: string, value: unknown) =>
  void old.set(
    PREFIX + id,
    typeof value === "string" ? value : JSON.stringify(value),
  );
const oldIds = () => [...old.keys()].map((key) => key.slice(PREFIX.length));

beforeEach(() => {
  old = new Map();
  refuseRemove = new Set();
  port = new FakePort();
  migratedMark = false;
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => old.get(key) ?? null,
    removeItem: (key: string) => {
      if (refuseRemove.has(key)) throw new Error("SecurityError");
      old.delete(key);
    },
    key: (index: number) => [...old.keys()][index] ?? null,
    get length() {
      return old.size;
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("EditorWorkspaceMigrationStep", () => {
  it("copies an old workspace unchanged, removes it and is done", async () => {
    const copy = { ...workspace("p1", 5), unpushed: true };
    putOld("p1", copy);

    const result = await start();

    assert.deepEqual(result, { success: true, recordsMigrated: 1, errors: [] });
    assert.deepEqual(port.records.get("p1"), copy);
    assert.deepEqual(oldIds(), []);
    assert.equal(migratedMark, true);
  });

  it("keeps a workspace edited since the first start when an invalid key keeps the step pending", async () => {
    putOld("bad", "{not json");
    putOld("p1", workspace("p1", 5));
    refuseRemove.add(`${PREFIX}p1`);

    const first = await start();
    assert.equal(first.success, false);
    assert.equal(migratedMark, false);
    assert.deepEqual(port.records.get("p1"), workspace("p1", 5));

    // The user edits; the old copy could not be removed and is still there.
    port.records.set("p1", workspace("p1", 9, "edited"));
    refuseRemove.clear();
    const second = await start();

    assert.equal(second.success, false);
    assert.deepEqual(port.records.get("p1"), workspace("p1", 9, "edited"));
    assert.deepEqual(port.saves, ["p1"]);
    assert.deepEqual(oldIds(), ["bad"]);
  });

  it("removes a valid key in the same start in which another key is invalid", async () => {
    putOld("bad", { schemaVersion: 2 });
    putOld("p1", workspace("p1", 5));

    const result = await start();

    assert.equal(result.success, false);
    assert.equal(result.recordsMigrated, 1);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0] ?? "", /-bad: expected schemaVersion 1/);
    assert.deepEqual(oldIds(), ["bad"]);
  });

  it("removes an old copy that IndexedDB holds equally new, without writing", async () => {
    putOld("p1", workspace("p1", 5));
    port.records.set("p1", workspace("p1", 5));

    const result = await start();

    assert.deepEqual(result, { success: true, recordsMigrated: 0, errors: [] });
    assert.deepEqual(port.saves, []);
    assert.deepEqual(oldIds(), []);
  });

  it("replaces an older IndexedDB copy", async () => {
    putOld("p1", workspace("p1", 5));
    port.records.set("p1", workspace("p1", 4));

    assert.equal((await start()).success, true);

    assert.deepEqual(port.records.get("p1"), workspace("p1", 5));
    assert.deepEqual(oldIds(), []);
  });

  it("reports a refused remove, moves the other keys and finishes at a later start", async () => {
    putOld("p1", workspace("p1", 5));
    putOld("p2", workspace("p2", 6));
    refuseRemove.add(`${PREFIX}p1`);

    const refused = await start();
    assert.equal(refused.success, false);
    assert.equal(migratedMark, false);
    assert.deepEqual(oldIds(), ["p1"]);
    assert.deepEqual(port.records.get("p2"), workspace("p2", 6));

    refuseRemove.clear();
    assert.equal((await start()).success, true);
    assert.deepEqual(oldIds(), []);
    assert.deepEqual(port.saves, ["p1", "p2"]);
  });

  it("treats a failed load as an error, not as nothing there", async () => {
    putOld("p1", workspace("p1", 5));
    port.records.set("p1", workspace("p1", 9));
    port.failLoad.add("p1");

    const result = await start();

    assert.equal(result.success, false);
    assert.deepEqual(port.saves, []);
    assert.deepEqual(port.records.get("p1"), workspace("p1", 9));
    assert.deepEqual(oldIds(), ["p1"]);
  });

  it.each([
    ["the save fails", () => port.failSave.add("p1")],
    ["the saved copy cannot be read back", () => port.dropSave.add("p1")],
  ])("keeps the old copy when %s", async (_name, arrange) => {
    putOld("p1", workspace("p1", 5));
    arrange();

    assert.equal((await start()).success, false);

    assert.deepEqual(oldIds(), ["p1"]);
    assert.equal(migratedMark, false);
  });

  it.each([undefined, null, "5"])(
    "keeps both copies when the old copy's updatedAt is %j",
    async (updatedAt) => {
      const kept = workspace("p1", 1);
      putOld("p1", { ...workspace("p1", 5), updatedAt });
      port.records.set("p1", kept);

      const result = await start();

      assert.equal(result.success, false);
      assert.match(result.errors[0] ?? "", /updatedAt/);
      assert.deepEqual(port.records.get("p1"), kept);
      assert.deepEqual(oldIds(), ["p1"]);
    },
  );

  it.each([undefined, Number.NaN, Number.POSITIVE_INFINITY, "9"])(
    "keeps both copies when the IndexedDB copy's updatedAt is %s",
    async (updatedAt) => {
      const kept = { ...workspace("p1", 1), updatedAt };
      putOld("p1", workspace("p1", 5));
      port.records.set("p1", kept);

      const result = await start();

      assert.equal(result.success, false);
      assert.match(result.errors[0] ?? "", /IndexedDB: updatedAt/);
      assert.deepEqual(port.records.get("p1"), kept);
      assert.deepEqual(oldIds(), ["p1"]);
    },
  );

  it("does not remove the old copy for a newer IndexedDB copy without files", async () => {
    const { files: _files, ...damaged } = workspace("p1", 9);
    putOld("p1", workspace("p1", 5));
    port.records.set("p1", damaged);

    assert.equal((await start()).success, false);

    assert.deepEqual(oldIds(), ["p1"]);
    assert.deepEqual(port.records.get("p1"), damaged);
  });

  it.each([
    [
      "a copy of another schema version",
      { ...workspace("p1", 9), schemaVersion: 2 },
    ],
    ["a null", null],
  ])("does not write over %s in IndexedDB", async (_name, other) => {
    putOld("p1", workspace("p1", 5));
    port.records.set("p1", other);

    const result = await start();

    assert.match(result.errors[0] ?? "", /IndexedDB: .*schemaVersion/);
    assert.deepEqual(port.saves, []);
    assert.deepEqual(port.records.get("p1"), other);
    assert.deepEqual(oldIds(), ["p1"]);
  });

  it("removes an empty value and is done", async () => {
    putOld("p1", "");

    assert.deepEqual(await start(), {
      success: true,
      recordsMigrated: 0,
      errors: [],
    });
    assert.deepEqual(oldIds(), []);
    assert.deepEqual(port.saves, []);
  });

  it.each([
    ["null", "null"],
    ["a list", "[]"],
    ["another session's copy", JSON.stringify(workspace("p2", 5))],
    ["no files", JSON.stringify({ ...workspace("p1", 5), files: undefined })],
    ["files as a list", JSON.stringify({ ...workspace("p1", 5), files: [] })],
    [
      "a workspace with a file entry without content",
      JSON.stringify({
        ...workspace("p1", 5),
        files: { "a.ts": { isNew: false, dirty: true, updatedAt: 5 } },
      }),
    ],
    [
      "a workspace with a reserved file key",
      JSON.stringify(workspace("p1", 5)).replace('"a.ts":{', '"__proto__":{'),
    ],
    [
      "a text as unpushed",
      JSON.stringify({ ...workspace("p1", 5), unpushed: "yes" }),
    ],
    [
      "a number as selected file",
      JSON.stringify({ ...workspace("p1", 5), selectedFileId: 3 }),
    ],
    [
      "more text than a browser stores",
      JSON.stringify(workspace("p1", 5, "x".repeat(5 * 1024 * 1024))),
    ],
  ])("keeps and reports an old value that is %s", async (_name, raw) => {
    putOld("p1", raw);

    const result = await start();

    assert.equal(result.success, false);
    assert.equal(result.errors.length, 1);
    assert.equal(old.get(`${PREFIX}p1`), raw);
    assert.deepEqual(port.saves, []);
  });

  it("changes nothing at a second start", async () => {
    putOld("bad", "[]");
    putOld("p1", workspace("p1", 5));
    putOld("p2", workspace("p2", 5));
    port.records.set("p2", workspace("p2", 8));

    const first = await start();
    const afterFirst = [new Map(old), structuredClone(port.records)];
    const second = await start();

    assert.deepEqual([old, port.records], afterFirst);
    assert.deepEqual(second.errors, first.errors);
    assert.deepEqual(port.saves, ["p1"]);
  });
});
