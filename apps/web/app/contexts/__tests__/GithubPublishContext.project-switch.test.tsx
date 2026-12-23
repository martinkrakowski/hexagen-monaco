// The saved link, preferences and dialog state belong to one project. After a
// switch none of them may be used for the next one, whether its own record is
// still loading or failed to load.

import { describe, it, vi, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import React from "react";
import { render, act, waitFor, cleanup } from "@testing-library/react";

import {
  ProjectExportRecordProvider,
  useProjectExportRecord,
  type ProjectExportRecordValue,
} from "../ProjectExportRecordContext";
import {
  GithubPublishProvider,
  useGithubPublish,
  type GithubPublishContextValue,
} from "../GithubPublishContext";

const harness = vi.hoisted(() => ({
  loadProjects: vi.fn(),
  postJson: vi.fn(),
}));

vi.mock("@/lib/wire.client", () => ({
  getSavedProjectsPersistence: () => ({
    loadProjects: harness.loadProjects,
    updateProjectRecord: async () => ({ success: true, value: undefined }),
  }),
  getEditorWorkspacePersistence: () => ({
    loadWorkspace: async () => ({ success: true, value: null }),
  }),
  getLogger: () => ({ warn: () => {}, errorWithException: () => {} }),
}));
vi.mock("@/lib/fetch-json", () => ({ postJson: harness.postJson }));
vi.mock("@/contexts/ExternalIntegrationContext", () => ({
  useExternalIntegration: () => ({
    isAuthenticated: true,
    canPublish: true,
    signIn: vi.fn(),
  }),
}));

const link = {
  owner: "me",
  repo: "first",
  branch: "main",
  defaultBranch: "main",
  lastCommitSha: null,
  htmlUrl: "https://github.com/me/first",
};
const loaded = {
  success: true,
  value: [{ id: "p1", githubLink: link, formState: {} }],
};

let publish: GithubPublishContextValue;
let record: ProjectExportRecordValue;
function Capture() {
  publish = useGithubPublish();
  record = useProjectExportRecord();
  return null;
}

const tree = (projectId: string) => (
  <ProjectExportRecordProvider projectId={projectId}>
    <GithubPublishProvider projectId={projectId} wizardData={{}}>
      <Capture />
    </GithubPublishProvider>
  </ProjectExportRecordProvider>
);

async function renderLinked() {
  const view = render(tree("p1"));
  await waitFor(() => assert.equal(record.connectedRepo?.repo, "first"));
  return view;
}

describe("GitHub publish across a project switch", () => {
  beforeEach(() => {
    harness.loadProjects.mockReset().mockResolvedValue(loaded);
    harness.postJson.mockReset().mockResolvedValue({
      kind: "http-error",
      status: 500,
      message: "nope",
    });
  });
  afterEach(cleanup);

  for (const [name, next] of [
    ["is still loading", () => new Promise(() => {})],
    ["failed to load", async () => ({ success: false })],
  ] as const) {
    it(`drops the previous link while the next record ${name}`, async () => {
      const view = await renderLinked();
      harness.loadProjects.mockImplementation(next);

      await act(async () => view.rerender(tree("p2")));

      assert.equal(record.githubLink, null);
      await act(async () => publish.requestGithubExport());
      assert.equal(publish.state.kind, "dialog-open");
      assert.equal(harness.postJson.mock.calls.length, 0);
    });
  }

  it("does not replay the previous project's publish on retry", async () => {
    const view = await renderLinked();
    await act(async () =>
      publish.submitPublishSettings({
        mode: "scaffold",
        commitMessage: "m",
        remember: false,
      }),
    );
    assert.equal(publish.state.kind, "error");
    const [, body] = harness.postJson.mock.calls[0]!;
    assert.equal(body.owner, "me");
    assert.equal(body.isPrivate, true);

    await act(async () => view.rerender(tree("p2")));
    assert.equal(publish.state.kind, "idle");
    await act(async () => publish.retryGithubExport());

    assert.equal(harness.postJson.mock.calls.length, 1);
  });

  it("keeps a publish that finishes late off the next project", async () => {
    let finish: (value: unknown) => void = () => {};
    harness.postJson.mockImplementation(
      () => new Promise((resolve) => (finish = resolve)),
    );
    const view = await renderLinked();
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = publish.submitGithubExport({
        repoName: "first",
        isPrivate: true,
        commitMessage: "m",
      });
    });
    await act(async () => view.rerender(tree("p2")));

    await act(async () => {
      finish({ kind: "success", data: { githubLink: link } });
      await pending;
    });

    assert.equal(publish.state.kind, "idle");
    assert.equal(record.githubLink, null);
  });
});
