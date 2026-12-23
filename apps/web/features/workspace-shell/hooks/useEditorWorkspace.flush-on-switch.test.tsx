import { describe, it, vi, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import { renderHook, act } from "@testing-library/react";

import { useEditorWorkspace } from "./useEditorWorkspace";

const harness = vi.hoisted(() => ({
  loadWorkspace: vi.fn(),
  saveWorkspace: vi.fn(),
  order: [] as string[],
}));

vi.mock("@/lib/wire", () => ({
  getEditorWorkspacePersistence: () => ({
    loadWorkspace: harness.loadWorkspace,
    saveWorkspace: harness.saveWorkspace,
    clearWorkspace: async () => ({ success: true, value: undefined }),
  }),
  getWizardPersistence: () => ({
    loadDraft: async () => ({ success: true, value: null }),
  }),
  getLogger: () => ({ warn: () => {} }),
  getMigrationReady: () => Promise.resolve(),
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("useEditorWorkspace save before switching", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    harness.order = [];
    harness.loadWorkspace.mockReset();
    harness.saveWorkspace.mockReset();
    harness.loadWorkspace.mockImplementation(async (id: string) => {
      harness.order.push(`load:${id}`);
      return { success: true, value: null };
    });
    harness.saveWorkspace.mockImplementation(async (id: string) => {
      harness.order.push(`save:${id}`);
      return { success: true, value: undefined };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes the pending change of the outgoing project before the next one loads", async () => {
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => result.current.setSessionId("A"));
    act(() => result.current.updateFile("a.ts", "edited"));
    harness.order = [];

    await act(async () => result.current.setSessionId("B"));

    assert.deepEqual(harness.order, ["save:A", "load:B"]);
    const [id, workspace] = harness.saveWorkspace.mock.calls[0];
    assert.equal(id, "A");
    assert.equal(workspace.files["a.ts"].content, "edited");
  });

  it("clears the outgoing files synchronously while the write is in flight", async () => {
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => result.current.setSessionId("A"));
    act(() => result.current.updateFile("a.ts", "edited"));
    const gate = deferred();
    harness.saveWorkspace.mockImplementation(async () => {
      await gate.promise;
      return { success: true, value: undefined };
    });

    act(() => {
      void result.current.setSessionId("B");
    });
    assert.equal(result.current.state.files.size, 0);
    await act(async () => {
      gate.resolve();
    });
  });

  it("writes only once when the debounce would have fired later", async () => {
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => result.current.setSessionId("A"));
    act(() => result.current.updateFile("a.ts", "edited"));
    await act(async () => result.current.setSessionId("B"));
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    assert.equal(harness.saveWorkspace.mock.calls.length, 1);
  });

  it("does not save after the session is discarded", async () => {
    const { result } = renderHook(() => useEditorWorkspace());
    harness.saveWorkspace.mockResolvedValue({
      success: true,
      value: undefined,
    });
    harness.order = [];
    harness.loadWorkspace.mockResolvedValue({ success: true, value: null });
    await act(async () => result.current.setSessionId("A"));
    act(() => result.current.updateFile("a.ts", "edited"));
    harness.saveWorkspace.mockClear();
    await act(async () => {
      await (
        result.current as unknown as { clearSession: () => Promise<void> }
      ).clearSession();
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    assert.equal(harness.saveWorkspace.mock.calls.length, 0);
  });

  it("does not load the first target when a second switch arrives during the write", async () => {
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => result.current.setSessionId("A"));
    act(() => result.current.updateFile("a.ts", "edited"));
    const gate = deferred();
    harness.saveWorkspace.mockImplementation(async () => {
      await gate.promise;
      return { success: true, value: undefined };
    });
    harness.order = [];

    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = result.current.setSessionId("B");
      second = result.current.setSessionId("C");
    });
    await act(async () => {
      gate.resolve();
      await first;
      await second;
    });

    assert.deepEqual(harness.order, ["load:C"]);
  });
});
