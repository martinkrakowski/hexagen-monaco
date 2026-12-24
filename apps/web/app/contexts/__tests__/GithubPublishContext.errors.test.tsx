// GH-publish PR-2: the publish provider's failure arms must thread the routes'
// snake_case error codes (workflow_scope_required / reauth_required) into the
// error state via mapGithubPublishFailure (NOT mocked here — it is pure), the
// success arm must carry the raw degraded-publish warning strings alongside
// the counts, and reconnectGithub must fire the integration context's signIn
// (the only token-refresh path — see the JSDoc on the context value).

import { describe, it, vi, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import React from "react";
import { render, act, waitFor, cleanup } from "@testing-library/react";

import { ExportProvider } from "../ExportContext";
import { useProjectExportRecord } from "../ProjectExportRecordContext";
import {
  useGithubPublish,
  type GithubPublishContextValue,
} from "../GithubPublishContext";
import { useZipExport, type ZipExportContextValue } from "../ZipExportContext";

const harness = vi.hoisted(() => {
  const state = {
    projects: [] as Array<Record<string, unknown>>,
    loadCalls: 0,
    /** Editor workspace files returned to loadEditorFiles (push flow input). */
    editorFiles: {} as Record<string, { content: string }>,
  };
  const port = {
    loadProjects: async () => {
      state.loadCalls += 1;
      return { success: true as const, value: state.projects };
    },
    saveProjects: async () => ({ success: true as const, value: undefined }),
    updateProjectRecord: async (
      id: string,
      updater: (p: Record<string, unknown>) => Record<string, unknown>,
    ) => {
      const index = state.projects.findIndex((p) => p.id === id);
      if (index === -1) {
        return {
          success: false as const,
          error: { kind: "NotFound", message: `No saved project ${id}` },
        };
      }
      const updated = updater(state.projects[index]);
      state.projects = state.projects.map((p, i) =>
        i === index ? updated : p,
      );
      return { success: true as const, value: updated };
    },
  };
  const logger = {
    warn: () => {},
    error: () => {},
    info: () => {},
    debug: () => {},
    errorWithException: () => {},
  };
  const postJson = vi.fn();
  const postForBlob = vi.fn();
  // Held in the harness (not created inside the mock factory) so every render
  // sees the SAME spy — reconnectGithub assertions need a stable reference.
  const signIn = vi.fn();
  const grant = { canPublish: true };
  return { state, port, logger, postJson, postForBlob, signIn, grant };
});

// Full factories: the provider reads exactly these named exports, and no
// transitive dependency of this test needs the real wire.client DI container.
vi.mock("@/lib/wire.client", () => ({
  getSavedProjectsPersistence: () => harness.port,
  getEditorWorkspacePersistence: () => ({
    loadWorkspace: async () => ({
      success: true as const,
      value: { files: harness.state.editorFiles },
    }),
  }),
  getLogger: () => harness.logger,
}));
vi.mock("@/lib/fetch-json", () => ({
  postJson: harness.postJson,
  postForBlob: harness.postForBlob,
}));
vi.mock("@/contexts/ActiveWorkspaceContext", () => ({
  useActiveWorkspace: () => ({
    activeWorkspace: {
      projectId: "p1",
      name: "Vellum",
      isDirty: false,
      lastModifiedAt: 0,
    },
    setActiveWorkspace: vi.fn(),
    clearActiveWorkspace: vi.fn(),
  }),
}));
vi.mock("@/contexts/ExternalIntegrationContext", () => ({
  useExternalIntegration: () => ({
    isAuthenticated: true,
    canPublish: harness.grant.canPublish,
    signIn: harness.signIn,
  }),
}));

const serverLink = {
  owner: "me",
  repo: "r",
  branch: "main",
  defaultBranch: "main",
  lastCommitSha: null,
  htmlUrl: "https://github.com/me/r",
};

function seedProjects(options: { linked: boolean }) {
  harness.state.projects = [
    {
      id: "p1",
      name: "Vellum",
      formState: {},
      updatedAt: 1,
      ...(options.linked ? { githubLink: { ...serverLink } } : {}),
    },
  ];
}

let ctx: GithubPublishContextValue;
let connectedRepo: { owner: string; repo: string } | null = null;
let zip: ZipExportContextValue;
function Capture() {
  zip = useZipExport();
  ctx = useGithubPublish();
  connectedRepo = useProjectExportRecord().connectedRepo;
  return null;
}

/** Mount the provider and wait for its port-backed mount load to settle. */
async function renderProvider() {
  render(
    <ExportProvider>
      <Capture />
    </ExportProvider>,
  );
  await waitFor(() => {
    assert.ok(harness.state.loadCalls >= 1, "mount load ran");
  });
}

/** Mount with a LINKED project and wait for the link to hydrate, so runMode
 * dispatches the editor push instead of falling back to the create dialog. */
async function renderLinkedProvider() {
  seedProjects({ linked: true });
  harness.state.editorFiles = { "src/index.ts": { content: "export {};" } };
  await renderProvider();
  await waitFor(() => {
    assert.ok(connectedRepo !== null, "githubLink hydrated");
  });
}

/** Drive the editor-push flow through the public settings-submit entry. */
async function submitEditorPush() {
  await act(async () => {
    await ctx.submitPublishSettings({
      mode: "editor",
      commitMessage: "push edits",
      remember: false,
    });
  });
}

describe("GithubPublishContext — GitHub publish/push error codes + degraded-publish warnings", () => {
  beforeEach(() => {
    seedProjects({ linked: false });
    harness.state.loadCalls = 0;
    harness.state.editorFiles = {};
    harness.postJson.mockReset();
    harness.signIn.mockReset();
    harness.grant.canPublish = true;
  });
  afterEach(cleanup);

  it("shows the server's message when the daily export limit refuses, and asks once", async () => {
    const message = "You've reached the free-tier daily limit of 10.";
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: message }), { status: 429 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    // The real helpers, so the message is read from the response itself.
    const real =
      await vi.importActual<typeof import("@/lib/fetch-json")>(
        "@/lib/fetch-json",
      );
    harness.postJson.mockImplementation(real.postJson);
    harness.postForBlob.mockImplementation(real.postForBlob);
    await renderProvider();

    await act(() => zip.exportZip());
    assert.deepEqual(zip.state, { kind: "error", message });
    await act(() =>
      ctx.submitGithubExport({
        repoName: "r",
        isPrivate: false,
        commitMessage: "init",
      }),
    );
    assert.ok(ctx.state.kind === "error");
    assert.equal(ctx.state.message, message);
    assert.equal(fetchMock.mock.calls.length, 2);
    vi.unstubAllGlobals();
  });

  it("scaffold publish 403 workflow_scope_required → error state carries the code and the server's message verbatim", async () => {
    const serverMessage =
      "GitHub rejected this push because it includes GitHub Actions workflow files. Reconnect GitHub to grant workflow permission, then retry.";
    harness.postJson.mockResolvedValue({
      kind: "http-error",
      status: 403,
      message: serverMessage,
      code: "workflow_scope_required",
    });
    await renderProvider();

    await act(async () => {
      await ctx.submitGithubExport({
        repoName: "r",
        isPrivate: false,
        commitMessage: "init",
      });
    });

    const state = ctx.state;
    assert.ok(state.kind === "error", "state is error");
    // The workflow-scope server message is user-ready — passes through verbatim.
    assert.strictEqual(state.message, serverMessage);
    assert.strictEqual(state.code, "workflow_scope_required");
  });

  it("editor push 401 reauth_required → session-expired copy + code", async () => {
    harness.postJson.mockResolvedValue({
      kind: "http-error",
      status: 401,
      message: "Unauthorized: GitHub session token not found",
      code: "reauth_required",
    });
    await renderLinkedProvider();

    await submitEditorPush();

    const state = ctx.state;
    assert.ok(state.kind === "error", "state is error");
    assert.strictEqual(
      state.message,
      "GitHub session expired — sign in again to push.",
    );
    assert.strictEqual(state.code, "reauth_required");
  });

  it("editor push codeless 401 → the exact pre-code session-expired copy (legacy fallback pinned)", async () => {
    harness.postJson.mockResolvedValue({
      kind: "http-error",
      status: 401,
      message: "Some raw server error",
      // No `code` — an older server (or a proxy-stripped body). The mapper's
      // fallback must preserve the pre-existing 401 client copy verbatim.
    });
    await renderLinkedProvider();

    await submitEditorPush();

    const state = ctx.state;
    assert.ok(state.kind === "error", "state is error");
    assert.strictEqual(
      state.message,
      "GitHub session expired — sign in again to push.",
    );
    assert.strictEqual(state.code, "reauth_required");
  });

  it("scaffold publish success with warnings → success state carries the raw strings AND the notice counts", async () => {
    const warnings = [
      "Skipped .github/workflows/sync-integrity.yml: the connected GitHub token lacks the 'workflow' scope.",
    ];
    harness.postJson.mockResolvedValue({
      kind: "success",
      data: {
        destinationUrl: "https://github.com/me/r",
        githubLink: { ...serverLink },
        warnings,
      },
    });
    await renderProvider();

    await act(async () => {
      await ctx.submitGithubExport({
        repoName: "r",
        isPrivate: false,
        commitMessage: "init",
      });
    });

    const state = ctx.state;
    assert.ok(state.kind === "success", "state is success");
    assert.deepStrictEqual(state.warnings, warnings);
    assert.deepStrictEqual(state.notices, { warnings: 1, errors: 0 });
  });

  it("reconnectGithub() fires the integration context's signIn", async () => {
    await renderProvider();

    act(() => {
      ctx.reconnectGithub();
    });

    assert.strictEqual(harness.signIn.mock.calls.length, 1);
  });

  it("requestGithubExport() asks for repository access first when the session has none", async () => {
    harness.grant.canPublish = false;
    await renderProvider();

    await act(async () => {
      await ctx.requestGithubExport();
    });

    assert.strictEqual(harness.signIn.mock.calls.length, 1);
    assert.strictEqual(ctx.state.kind, "idle");
  });

  it("requestGithubExport() opens the dialog when publishing is authorized", async () => {
    await renderProvider();

    await act(async () => {
      await ctx.requestGithubExport();
    });

    assert.strictEqual(harness.signIn.mock.calls.length, 0);
    assert.strictEqual(ctx.state.kind, "dialog-open");
  });
});
