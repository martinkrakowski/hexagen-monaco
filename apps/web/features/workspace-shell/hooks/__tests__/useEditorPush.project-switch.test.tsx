// A push that finishes after a project switch belongs to the earlier project.

import { describe, it, vi, afterEach } from "vitest";
import assert from "node:assert/strict";
import { renderHook, act, cleanup } from "@testing-library/react";

import { useEditorPush } from "../useEditorPush";

const harness = vi.hoisted(() => ({
  postJson: vi.fn(),
  record: {
    githubLink: { owner: "me", repo: "r", branch: "main" },
    connectedRepo: { owner: "me", repo: "r" },
    persistGithubLink: async () => {},
  },
}));

vi.mock("@/lib/fetch-json", () => ({ postJson: harness.postJson }));
vi.mock("@/contexts/ProjectExportRecordContext", () => ({
  useProjectExportRecord: () => harness.record,
}));

describe("useEditorPush across a project switch", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  for (const [name, reply] of [
    ["success", { kind: "success", data: { commitSha: "s", commitUrl: "u" } }],
    ["failure", { kind: "http-error", status: 500, message: "nope" }],
  ] as const) {
    it(`leaves the next project alone on a late ${name}`, async () => {
      vi.stubGlobal("open", vi.fn());
      let finish: () => void = () => {};
      harness.postJson.mockImplementation(
        () => new Promise((resolve) => (finish = () => resolve(reply))),
      );
      const onPushed = vi.fn();
      const view = renderHook(
        (projectId: string) =>
          useEditorPush({
            projectId,
            files: { "a.ts": "x" },
            unpushed: true,
            onPushed,
          }),
        { initialProps: "p1" },
      );
      act(() => {
        void view.result.current.onPush!();
      });
      view.rerender("p2");

      await act(async () => finish());

      assert.equal(onPushed.mock.calls.length, 0);
      assert.equal(view.result.current.pushError, null);
    });
  }
});
