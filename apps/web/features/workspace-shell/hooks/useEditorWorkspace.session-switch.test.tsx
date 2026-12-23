import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { renderHook, act } from "@testing-library/react";

import { useEditorWorkspace } from "./useEditorWorkspace";

const harness = vi.hoisted(() => ({ loadWorkspace: vi.fn() }));

vi.mock("@/lib/wire", () => ({
  getEditorWorkspacePersistence: () => ({
    loadWorkspace: harness.loadWorkspace,
    saveWorkspace: async () => ({ success: true, value: undefined }),
  }),
  getWizardPersistence: () => ({
    loadDraft: async () => ({ success: true, value: null }),
  }),
  getLogger: () => ({ warn: () => {} }),
  getMigrationReady: () => Promise.resolve(),
}));

describe("useEditorWorkspace session switch", () => {
  it("drops the previous session's files while the next one loads", async () => {
    harness.loadWorkspace.mockResolvedValue({ success: true, value: null });
    const { result } = renderHook(() => useEditorWorkspace());
    await act(async () => result.current.setSessionId("first"));
    act(() => result.current.updateFile("a.ts", "hello"));
    assert.equal(result.current.state.files.size, 1);

    harness.loadWorkspace.mockImplementation(() => new Promise(() => {}));
    act(() => {
      void result.current.setSessionId("second");
    });

    assert.equal(result.current.state.files.size, 0);
  });
});
