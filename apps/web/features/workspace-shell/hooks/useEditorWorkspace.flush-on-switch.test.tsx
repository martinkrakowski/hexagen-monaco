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
    assert.equal(harness.saveWorkspace.mock.calls[0][0], "A");
    assert.equal(
      harness.saveWorkspace.mock.calls[0][1].files["a.ts"].content,
      "edited",
    );
    await act(async () => {
      gate.resolve();
    });
  });

  it("writes only once when the debounce would have fired later", async () => {
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => result.current.setSessionId("A"));
    act(() => result.current.updateFile("a.ts", "edited"));
    await act(async () => result.current.setSessionId("B"));
    // Written by the switch itself, before any timer could have fired.
    assert.equal(harness.saveWorkspace.mock.calls.length, 1);
    assert.equal(harness.saveWorkspace.mock.calls[0][0], "A");
    assert.equal(
      harness.saveWorkspace.mock.calls[0][1].files["a.ts"].content,
      "edited",
    );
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
    assert.equal(harness.saveWorkspace.mock.calls[0][0], "A");
    assert.equal(
      harness.saveWorkspace.mock.calls[0][1].files["a.ts"].content,
      "edited",
    );
  });

  it("keeps a second switch back to the same project behind the write in flight", async () => {
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => result.current.setSessionId("A"));
    act(() => result.current.updateFile("a.ts", "edited"));
    const gate = deferred();
    harness.saveWorkspace.mockImplementation(async (id: string) => {
      harness.order.push(`save:${id}`);
      await gate.promise;
      harness.order.push(`saved:${id}`);
      return { success: true, value: undefined };
    });
    harness.order = [];

    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = result.current.setSessionId("B");
      second = result.current.setSessionId("A");
    });
    await act(async () => {
      await Promise.resolve();
    });
    assert.deepEqual(harness.order, ["save:A"]);
    await act(async () => {
      gate.resolve();
      await first;
      await second;
    });
    assert.deepEqual(harness.order, ["save:A", "saved:A", "load:A"]);
    assert.equal(
      harness.saveWorkspace.mock.calls[0][1].files["a.ts"].content,
      "edited",
    );
  });

  it("writes nothing for the incoming project until its load completes", async () => {
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => result.current.setSessionId("A"));
    act(() => result.current.updateFile("a.ts", "edited"));
    const gate = deferred();
    harness.loadWorkspace.mockImplementation(async (id: string) => {
      harness.order.push(`load:${id}`);
      await gate.promise;
      return { success: true, value: null };
    });
    let switching!: Promise<void>;
    await act(async () => {
      switching = result.current.setSessionId("B");
      await Promise.resolve();
    });
    harness.saveWorkspace.mockClear();
    act(() => result.current.selectFile("x.ts"));
    act(() => result.current.updateFile("x.ts", "typed"));
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    assert.equal(harness.saveWorkspace.mock.calls.length, 0);
    await act(async () => {
      gate.resolve();
      await switching;
      vi.advanceTimersByTime(2000);
    });
    assert.equal(harness.saveWorkspace.mock.calls.length, 0);
  });

  it("shows the outgoing project as not saved and still loads when the write fails", async () => {
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => result.current.setSessionId("A"));
    act(() => result.current.updateFile("a.ts", "edited"));
    harness.saveWorkspace.mockResolvedValue({
      success: false,
      error: new Error("disk"),
    });
    harness.order = [];
    await act(async () => result.current.setSessionId("B"));
    assert.deepEqual(harness.order, ["load:B"]);
    assert.equal(result.current.notSaving, true);
    assert.equal(result.current.unsavedSessionId, "A");
    assert.equal(harness.saveWorkspace.mock.calls[0][0], "A");
    assert.equal(
      harness.saveWorkspace.mock.calls[0][1].files["a.ts"].content,
      "edited",
    );
  });

  it("still loads when the write throws and never writes that copy again by itself", async () => {
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => result.current.setSessionId("A"));
    act(() => result.current.updateFile("a.ts", "edited"));
    harness.saveWorkspace.mockRejectedValueOnce(new Error("boom"));
    harness.order = [];
    await act(async () => result.current.setSessionId("B"));
    assert.deepEqual(harness.order, ["load:B"]);
    assert.equal(result.current.notSaving, true);
    assert.equal(result.current.unsavedSessionId, "A");
    assert.equal(harness.saveWorkspace.mock.calls[0][0], "A");
    assert.equal(
      harness.saveWorkspace.mock.calls[0][1].files["a.ts"].content,
      "edited",
    );

    harness.saveWorkspace.mockClear();
    await act(async () => result.current.setSessionId("A"));
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    assert.equal(harness.saveWorkspace.mock.calls.length, 0);
  });

  it("makes a switch back wait for a write that the debounce timer started", async () => {
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => result.current.setSessionId("A"));
    act(() => result.current.updateFile("a.ts", "edited"));
    const gate = deferred();
    harness.saveWorkspace.mockImplementation(
      async (
        id: string,
        ws: { files: Record<string, { content: string }> },
      ) => {
        harness.order.push(`save:${id}:${ws.files["a.ts"].content}`);
        await gate.promise;
        harness.order.push(`saved:${id}`);
        return { success: true, value: undefined };
      },
    );
    harness.order = [];
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    assert.deepEqual(harness.order, ["save:A:edited"]);

    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = result.current.setSessionId("B");
      second = result.current.setSessionId("A");
    });
    await act(async () => {
      await Promise.resolve();
    });
    assert.deepEqual(harness.order, ["save:A:edited"]);
    await act(async () => {
      gate.resolve();
      await first;
      await second;
    });
    assert.deepEqual(harness.order, ["save:A:edited", "saved:A", "load:A"]);
  });

  it("stops waiting for a write that never returns, shows not saved and loads", async () => {
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => result.current.setSessionId("A"));
    act(() => result.current.updateFile("a.ts", "edited"));
    harness.saveWorkspace.mockImplementation(() => new Promise(() => {}));
    harness.order = [];
    let switching!: Promise<void>;
    act(() => {
      switching = result.current.setSessionId("B");
    });
    await act(async () => {
      await Promise.resolve();
    });
    assert.deepEqual(harness.order, []);
    assert.equal(harness.saveWorkspace.mock.calls[0][0], "A");
    assert.equal(
      harness.saveWorkspace.mock.calls[0][1].files["a.ts"].content,
      "edited",
    );
    await act(async () => {
      vi.advanceTimersByTime(30000);
      await switching;
    });
    assert.deepEqual(harness.order, ["load:B"]);
    assert.equal(result.current.notSaving, true);
  });

  it("never lets an older write of a project land after a newer one", async () => {
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => result.current.setSessionId("A"));
    const gates = [deferred(), deferred()];
    gates[1].resolve();
    let calls = 0;
    let stored = "";
    harness.saveWorkspace.mockImplementation(
      async (
        _id: string,
        ws: { files: Record<string, { content: string }> },
      ) => {
        const n = calls++;
        await gates[n].promise;
        stored = ws.files["a.ts"].content;
        return { success: true, value: undefined };
      },
    );
    act(() => result.current.updateFile("a.ts", "old"));
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    act(() => result.current.updateFile("a.ts", "new"));
    let switching!: Promise<void>;
    act(() => {
      switching = result.current.setSessionId("B");
    });
    await act(async () => {
      await Promise.resolve();
    });
    gates[0].resolve();
    await act(async () => {
      await switching;
    });
    assert.equal(calls, 2);
    assert.equal(stored, "new");
  });

  it("marks the project whose own write failed after the switch", async () => {
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => result.current.setSessionId("A"));
    const gate = deferred();
    harness.saveWorkspace.mockImplementation(async () => {
      await gate.promise;
      return { success: false, error: new Error("disk") };
    });
    act(() => result.current.updateFile("a.ts", "edited"));
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    assert.equal(harness.saveWorkspace.mock.calls[0][0], "A");
    assert.equal(
      harness.saveWorkspace.mock.calls[0][1].files["a.ts"].content,
      "edited",
    );
    let switching!: Promise<void>;
    act(() => {
      switching = result.current.setSessionId("B");
    });
    await act(async () => {
      gate.resolve();
      await switching;
    });
    assert.equal(result.current.unsavedSessionId, "A");
    assert.equal(result.current.notSaving, true);
  });
});
