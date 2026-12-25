import { describe, it, vi, beforeEach } from "vitest";
import assert from "node:assert/strict";

const idb = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  getDelay: null as (() => Promise<void>) | null,
}));
vi.mock("idb-keyval", () => ({
  get: vi.fn(async (key: string) => {
    if (idb.getDelay) await idb.getDelay();
    return idb.store.get(key);
  }),
  set: vi.fn(async (key: string, value: unknown) => {
    idb.store.set(key, value);
  }),
  del: vi.fn(async (key: string) => {
    idb.store.delete(key);
  }),
  update: vi.fn(async (key: string, updater: (val: unknown) => unknown) => {
    const current = idb.store.get(key);
    idb.store.set(key, updater(current));
  }),
}));

import { IDBEditorWorkspaceAdapter } from "./idb-editor-workspace.adapter";
import { set, update } from "idb-keyval";
import type { PersistedEditorWorkspace } from "@hexagen/shared";

const WORKSPACE_KEY = "hexagen:workspace:";
const LIFT_KEY = "hexagen:workspace-lift";

const ws = (sessionId: string): PersistedEditorWorkspace => ({
  schemaVersion: 1,
  sessionId,
  updatedAt: 100,
  selectedFileId: null,
  files: {},
  unpushed: false,
});

describe("IDBEditorWorkspaceAdapter lift stamp", () => {
  beforeEach(() => {
    idb.store.clear();
    idb.getDelay = null;
  });

  it("round-trips a lift stamp per session id and leaves other ids alone", async () => {
    const adapter = new IDBEditorWorkspaceAdapter();
    const stampA = {
      ownerId: "u1",
      rev: 5,
      syncedUpdatedAt: 100,
      confirmed: true,
      discarded: false,
    };
    const stampB = {
      ownerId: "u1",
      rev: 9,
      syncedUpdatedAt: 200,
      confirmed: false,
      discarded: false,
    };

    await adapter.setLiftStamp("s1", stampA);
    await adapter.setLiftStamp("s2", stampB);

    assert.deepEqual(await adapter.getLiftStamp("s1"), stampA);
    assert.deepEqual(await adapter.getLiftStamp("s2"), stampB);

    // The map shape means both entries coexist under one key:
    const raw = idb.store.get(LIFT_KEY) as Record<string, unknown>;
    assert.ok(raw);
    assert.ok("s1" in raw && "s2" in raw, "both ids present in one map key");
    assert.deepEqual(
      (raw.s1 as { rev: number }).rev,
      5,
      "s2's write did not clobber s1",
    );
  });

  it("two concurrent setLiftStamp calls both land", async () => {
    const adapter = new IDBEditorWorkspaceAdapter();
    idb.getDelay = () => new Promise((resolve) => setTimeout(resolve, 10));

    const stampA = {
      ownerId: "u1",
      rev: 1,
      syncedUpdatedAt: 100,
      confirmed: true,
      discarded: false,
    };
    const stampB = {
      ownerId: "u1",
      rev: 2,
      syncedUpdatedAt: 200,
      confirmed: true,
      discarded: false,
    };

    await Promise.all([
      adapter.setLiftStamp("s1", stampA),
      adapter.setLiftStamp("s2", stampB),
    ]);

    const raw = idb.store.get(LIFT_KEY) as Record<string, unknown>;
    assert.ok(raw);
    assert.ok("s1" in raw && "s2" in raw, "both concurrent writes survived");
    assert.deepEqual((raw.s1 as { rev: number }).rev, 1);
    assert.deepEqual((raw.s2 as { rev: number }).rev, 2);
  });

  it("clearWorkspace removes the stamp entry but not another id's", async () => {
    const adapter = new IDBEditorWorkspaceAdapter();
    await adapter.setLiftStamp("keep", {
      ownerId: "u1",
      rev: 3,
      syncedUpdatedAt: 100,
      confirmed: true,
      discarded: false,
    });
    await adapter.setLiftStamp("gone", {
      ownerId: "u1",
      rev: 7,
      syncedUpdatedAt: 200,
      confirmed: false,
      discarded: false,
    });
    idb.store.set(`${WORKSPACE_KEY}keep`, ws("keep"));
    idb.store.set(`${WORKSPACE_KEY}gone`, ws("gone"));

    await adapter.clearWorkspace("gone");

    assert.equal(idb.store.has(`${WORKSPACE_KEY}gone`), false);
    assert.equal(idb.store.has(`${WORKSPACE_KEY}keep`), true);
    assert.equal(await adapter.getLiftStamp("gone"), null);
    assert.deepEqual(await adapter.getLiftStamp("keep"), {
      ownerId: "u1",
      rev: 3,
      syncedUpdatedAt: 100,
      confirmed: true,
      discarded: false,
    });
  });

  it("setLiftStamp(null) removes only that id's entry", async () => {
    const adapter = new IDBEditorWorkspaceAdapter();
    await adapter.setLiftStamp("s1", {
      ownerId: "u1",
      rev: 1,
      syncedUpdatedAt: 100,
      confirmed: true,
      discarded: false,
    });
    await adapter.setLiftStamp("s2", {
      ownerId: "u1",
      rev: 2,
      syncedUpdatedAt: 200,
      confirmed: true,
      discarded: false,
    });

    await adapter.setLiftStamp("s1", null);

    assert.equal(await adapter.getLiftStamp("s1"), null);
    assert.deepEqual(await adapter.getLiftStamp("s2"), {
      ownerId: "u1",
      rev: 2,
      syncedUpdatedAt: 200,
      confirmed: true,
      discarded: false,
    });
  });

  it("setLiftStamp goes through one update() call and keeps other documents' stamps", async () => {
    vi.mocked(update).mockClear();
    // Two tabs (separate write queues) saving different documents: their
    // read-modify-writes must not clobber each other. With getDelay the old
    // two-transaction (get + set) form interleaves and one stamp is lost.
    const a1 = new IDBEditorWorkspaceAdapter();
    const a2 = new IDBEditorWorkspaceAdapter();
    idb.getDelay = () => new Promise((resolve) => setTimeout(resolve, 10));
    const stampA = {
      ownerId: "u1",
      rev: 1,
      syncedUpdatedAt: 100,
      confirmed: true,
      discarded: false,
    };
    const stampB = {
      ownerId: "u1",
      rev: 2,
      syncedUpdatedAt: 200,
      confirmed: false,
      discarded: false,
    };
    await Promise.all([
      a1.setLiftStamp("s1", stampA),
      a2.setLiftStamp("s2", stampB),
    ]);
    idb.getDelay = null;

    const raw = idb.store.get(LIFT_KEY) as Record<string, unknown> | undefined;
    assert.ok(raw, "stamp map written");
    assert.ok(
      "s1" in raw && "s2" in raw,
      "both ids survived the concurrent writes",
    );
    assert.deepEqual((raw!.s1 as { rev: number }).rev, 1);
    assert.deepEqual((raw!.s2 as { rev: number }).rev, 2);
    assert.equal(
      vi.mocked(update).mock.calls.length,
      2,
      "each setLiftStamp goes through a single update() call",
    );
  });
});

describe("IDBEditorWorkspaceAdapter loadWorkspace", () => {
  beforeEach(() => {
    idb.store.clear();
    idb.getDelay = null;
  });

  it("loadWorkspace still ignores a schemaVersion other than 1", async () => {
    const adapter = new IDBEditorWorkspaceAdapter();
    idb.store.set(`${WORKSPACE_KEY}bad`, { ...ws("bad"), schemaVersion: 2 });
    idb.store.set(`${WORKSPACE_KEY}old`, { ...ws("old"), schemaVersion: 0 });

    assert.deepEqual(await adapter.loadWorkspace("bad"), {
      success: true,
      value: null,
    });
    assert.deepEqual(await adapter.loadWorkspace("old"), {
      success: true,
      value: null,
    });
    // A v1 record is still returned.
    idb.store.set(`${WORKSPACE_KEY}good`, ws("good"));
    const good = await adapter.loadWorkspace("good");
    assert.ok(good.success && good.value !== null);
    assert.equal(good.value?.sessionId, "good");
  });
});

describe("IDBEditorWorkspaceAdapter recordConflict", () => {
  beforeEach(() => {
    idb.store.clear();
    vi.mocked(update).mockClear();
    vi.mocked(set).mockClear();
  });

  it("recordConflict goes through one update() call", async () => {
    const adapter = new IDBEditorWorkspaceAdapter();
    await adapter.recordConflict({
      id: "c1",
      at: new Date().toISOString(),
      where: "load",
      stampRev: 1,
      serverRev: 2,
    });
    // Single transaction: recordConflict goes through update() once and not a
    // separate get()/set() pair.
    assert.equal(
      vi.mocked(update).mock.calls.length,
      1,
      "single update() call",
    );
    assert.equal(
      vi.mocked(update).mock.calls[0]![0],
      "hexagen:workspace-conflicts",
    );
    assert.equal(vi.mocked(set).mock.calls.length, 0, "no separate set() call");
  });
});

describe("IDBEditorWorkspaceAdapter conflict backups", () => {
  beforeEach(() => {
    idb.store.clear();
    idb.getDelay = null;
  });

  it("keeps the newest three per id, oldest first, and leaves other ids alone", async () => {
    const adapter = new IDBEditorWorkspaceAdapter();
    const mine = "11111111-1111-4111-8111-111111111111";
    const other = "22222222-2222-4222-8222-222222222222";

    for (const at of ["1", "2"]) {
      const result = await adapter.addConflictBackup({
        sessionId: other,
        lost: "this-device",
        at,
        serverRev: 1,
        ownerId: "u1",
        workspace: { ...ws(other), updatedAt: Number(at) * 10 },
      });
      assert.ok(result.success);
    }
    for (const at of ["1", "2", "3", "4"]) {
      const result = await adapter.addConflictBackup({
        sessionId: mine,
        lost: "other-device",
        at,
        serverRev: 2,
        ownerId: "u1",
        // A different workspace per backup: identical content would be
        // REPLACED by addConflictBackup, not stacked.
        workspace: { ...ws(mine), updatedAt: Number(at) * 10 },
      });
      assert.ok(result.success);
    }

    const listed = await adapter.listConflictBackups(mine);
    assert.ok(listed.success);
    assert.deepEqual(
      listed.value!.map((b) => b.at),
      ["2", "3", "4"],
      "the fourth backup dropped the oldest",
    );

    const untouched = await adapter.listConflictBackups(other);
    assert.ok(untouched.success);
    assert.deepEqual(
      untouched.value!.map((b) => b.at),
      ["1", "2"],
      "another id's backups are untouched",
    );
  });

  it("addConflictBackup replaces the newest backup with the same lost, serverRev and workspace, and keeps another serverRev", async () => {
    const adapter = new IDBEditorWorkspaceAdapter();
    const mine = "33333333-3333-4333-8333-333333333333";

    // One DIFFERENT earlier backup.
    const first = await adapter.addConflictBackup({
      sessionId: mine,
      lost: "this-device",
      at: "0",
      serverRev: 1,
      ownerId: "u1",
      workspace: { ...ws(mine), updatedAt: 10 },
    });
    assert.ok(first.success);

    // Three with the same lost, serverRev and workspace: only the last stays.
    for (const at of ["1", "2", "3"]) {
      const result = await adapter.addConflictBackup({
        sessionId: mine,
        lost: "other-device",
        at,
        serverRev: 2,
        ownerId: "u1",
        workspace: ws(mine),
      });
      assert.ok(result.success);
    }

    const listed = await adapter.listConflictBackups(mine);
    assert.ok(listed.success);
    assert.deepEqual(
      listed.value!.map((b) => b.at),
      ["0", "3"],
      "the identical backups collapsed into the newest",
    );

    // Same content but another serverRev: added, not replaced.
    const otherRev = await adapter.addConflictBackup({
      sessionId: mine,
      lost: "other-device",
      at: "4",
      serverRev: 3,
      ownerId: "u1",
      workspace: ws(mine),
    });
    assert.ok(otherRev.success);
    const listed2 = await adapter.listConflictBackups(mine);
    assert.ok(listed2.success);
    assert.deepEqual(
      listed2.value!.map((b) => b.at),
      ["0", "3", "4"],
      "the other-serverRev backup was added",
    );
  });
});

describe("IDBEditorWorkspaceAdapter.loadStoredWorkspace", () => {
  beforeEach(() => {
    idb.store.clear();
    idb.getDelay = null;
  });

  it("hands over a value of another schema version, which loadWorkspace answers with null", async () => {
    const adapter = new IDBEditorWorkspaceAdapter();
    const other = { ...ws("p1"), schemaVersion: 2 };
    idb.store.set(`${WORKSPACE_KEY}p1`, other);

    assert.deepEqual(await adapter.loadStoredWorkspace("p1"), {
      success: true,
      value: other,
    });
    assert.deepEqual(await adapter.loadWorkspace("p1"), {
      success: true,
      value: null,
    });
  });

  it("tells nothing stored from a stored null, and fails when the read fails", async () => {
    const adapter = new IDBEditorWorkspaceAdapter();
    assert.deepEqual(await adapter.loadStoredWorkspace("p1"), {
      success: true,
      value: undefined,
    });
    idb.store.set(`${WORKSPACE_KEY}p1`, null);
    assert.deepEqual(await adapter.loadStoredWorkspace("p1"), {
      success: true,
      value: null,
    });

    idb.getDelay = async () => {
      throw new Error("refused");
    };
    assert.equal((await adapter.loadStoredWorkspace("p1")).success, false);
  });
});
