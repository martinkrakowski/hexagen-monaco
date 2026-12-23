import { describe, it, vi, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import { renderHook, act } from "@testing-library/react";

const harness = vi.hoisted(() => ({
  user: null as string | null,
  store: new Map<string, unknown>(),
  port: null as unknown,
}));

vi.mock("idb-keyval", () => ({
  get: vi.fn(async (key: string) => harness.store.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    harness.store.set(key, value);
  }),
  del: vi.fn(async (key: string) => {
    harness.store.delete(key);
  }),
  update: vi.fn(async (key: string, updater: (val: unknown) => unknown) => {
    harness.store.set(key, updater(harness.store.get(key)));
  }),
}));

vi.mock("@/lib/wire", () => ({
  getEditorWorkspacePersistence: () => harness.port,
  getWizardPersistence: () => ({
    loadDraft: async () => ({ success: true, value: null }),
  }),
  getLogger: () => ({ warn: () => {} }),
  getMigrationReady: () => Promise.resolve(),
}));

import {
  CachedEditorWorkspaceAdapter,
  HttpEditorWorkspaceAdapter,
} from "../../../app/lib/adapters/http-editor-workspace.adapter";
import { IDBEditorWorkspaceAdapter } from "../../../app/lib/adapters/idb-editor-workspace.adapter";
import { useEditorWorkspace } from "./useEditorWorkspace";

const ID = "11111111-1111-4111-8111-111111111111";
const file = (content: string) => ({
  content,
  isNew: false,
  dirty: true,
  updatedAt: 1,
});

beforeEach(async () => {
  vi.useFakeTimers();
  harness.store.clear();
  harness.user = null;
  const cache = new IDBEditorWorkspaceAdapter();
  await cache.saveWorkspace(ID, {
    schemaVersion: 1,
    sessionId: ID,
    updatedAt: 1,
    selectedFileId: "a.ts",
    files: { "a.ts": file("kept") },
    unpushed: false,
  });
  await cache.setLiftStamp(ID, {
    ownerId: "user-alice",
    rev: 1,
    syncedUpdatedAt: 1,
    confirmed: true,
  });
  harness.port = new CachedEditorWorkspaceAdapter(
    cache,
    new HttpEditorWorkspaceAdapter(
      (async () => new Response(null, { status: 503 })) as typeof fetch,
    ),
    () => null,
    async () => harness.user,
    { warn: () => {} } as never,
  );
});

afterEach(() => vi.useRealTimers());

const stored = () =>
  (
    harness.store.get(`hexagen:workspace:${ID}`) as {
      files: Record<string, { content: string }>;
    }
  ).files["a.ts"]!.content;

const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

describe("useEditorWorkspace before the sign-in is confirmed", () => {
  it("takes no edit, then opens the stored copy and saves", async () => {
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => {
      await result.current.setSessionId(ID);
    });
    assert.equal(result.current.unconfirmed, true);
    assert.equal(result.current.isLoaded, false);
    act(() => result.current.updateFile("a.ts", "typed too early"));
    assert.equal(result.current.state.files.size, 0);

    harness.user = "user-alice";
    await tick(5_000);
    assert.equal(result.current.unconfirmed, false);
    assert.equal(result.current.state.files.get("a.ts")?.content, "kept");

    act(() => result.current.updateFile("a.ts", "typed"));
    await tick(500);
    assert.equal(stored(), "typed");
    assert.equal(result.current.notSaving, false);
  });

  it("keeps the typed text and says so when a save is refused", async () => {
    harness.user = "user-alice";
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => {
      await result.current.setSessionId(ID);
    });
    harness.user = "user-bob";
    act(() => result.current.updateFile("a.ts", "typed"));
    await tick(500);
    assert.equal(result.current.notSaving, true);
    assert.equal(result.current.state.files.get("a.ts")?.content, "typed");
    assert.equal(stored(), "kept");
  });
});
