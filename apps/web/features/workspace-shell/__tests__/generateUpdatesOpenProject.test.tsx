// The real lifecycle, saved-projects hook and summary step over an in-memory
// project port. Only the port, the publish/export contexts and fetch are fake.
import { describe, it, vi, beforeEach, afterEach } from "vitest";
import assert from "node:assert";
import {
  render,
  screen,
  act,
  waitFor,
  fireEvent,
  cleanup,
} from "@testing-library/react";
import { FormProvider, useForm } from "react-hook-form";
import type { ProjectConfig } from "@hexagen/project-configuration";
import type { PersistenceError, SavedProject } from "@hexagen/shared";

const store = vi.hoisted(() => {
  const state = {
    projects: [] as SavedProject[],
    writes: 0,
    creates: 0,
    writeError: null as PersistenceError | null,
  };
  const port = {
    loadProjects: async () => ({
      success: true as const,
      value: structuredClone(state.projects),
    }),
    saveProjects: async () => ({ success: true as const, value: undefined }),
    createProjectRecord: async (project: SavedProject) => {
      state.creates += 1;
      state.projects = [structuredClone(project), ...state.projects];
      return { success: true as const, value: project };
    },
    deleteProjectRecord: async (id: string) => {
      state.projects = state.projects.filter((p) => p.id !== id);
      return { success: true as const, value: undefined };
    },
    updateProjectRecord: async (
      id: string,
      updater: (project: SavedProject) => SavedProject,
    ) => {
      const found = state.projects.find((p) => p.id === id);
      if (!found) {
        return {
          success: false as const,
          error: { kind: "NotFound" as const, message: "gone" },
        };
      }
      const current = structuredClone(found);
      const updated = updater(current);
      if (updated === current) {
        return { success: true as const, value: current };
      }
      if (state.writeError) {
        return { success: false as const, error: state.writeError };
      }
      state.writes += 1;
      state.projects = state.projects.map((p) => (p.id === id ? updated : p));
      return { success: true as const, value: updated };
    },
  };
  return { state, port };
});

vi.mock("../../../app/lib/wire.client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../app/lib/wire.client")>()),
  getMigrationReady: vi.fn(async () => {}),
  getSavedProjectsPersistence: vi.fn(() => store.port),
}));
vi.mock("@/contexts/ZipExportContext", () => ({
  useZipExport: () => ({
    state: { kind: "idle" },
    canExport: false,
    exportZip: vi.fn(),
  }),
}));
vi.mock("@/contexts/GithubPublishContext", () => ({
  useGithubPublish: () => ({
    isAuthenticated: false,
    isPublishing: false,
    requestGithubExport: vi.fn(),
    openPublishSettings: vi.fn(),
  }),
}));
vi.mock("@/contexts/ProjectExportRecordContext", () => ({
  useProjectExportRecord: () => ({ connectedRepo: null }),
}));
vi.mock("../../project-wizard/steps/summary-step/AddOnsSummary", () => ({
  AddOnsSummary: () => null,
}));

import { ActiveWorkspaceProvider } from "../../../app/contexts/ActiveWorkspaceContext";
import { setActiveTenantId } from "../../../app/lib/active-tenant";
import { emptyFormValues } from "@/project-config-presets";
import {
  useProjectLifecycle,
  type UseProjectLifecycleReturn,
} from "../hooks/useProjectLifecycle";
import { useWorkspaceShellUi } from "../hooks/useWorkspaceShellUi";
import { useActiveWorkspace } from "@/contexts/ActiveWorkspaceContext";
import { SummaryStep } from "../../project-wizard/steps/SummaryStep";

const LINK = { owner: "octo", repo: "shop" };
const IMPORTED_YAML = [
  "# a comment only the original text has",
  "system: shop",
  "bounded_contexts:",
  "  - name: billing",
  "    layers:",
  "      application:",
  "        ports:",
  "          in: [ProcessPaymentPort]",
  "",
].join("\n");

function formValues(workspaceName: string, imported = false): ProjectConfig {
  const values = structuredClone(emptyFormValues) as ProjectConfig;
  values.governance.workspaceName = workspaceName;
  values.boundedContexts = [
    {
      ...structuredClone(values.boundedContexts[0]),
      id: "ctx-1",
      name: "billing",
    } as ProjectConfig["boundedContexts"][number],
  ];
  if (imported) values.manifestSource = "imported";
  return values;
}

function record(id: string, imported = false): SavedProject {
  return {
    id,
    name: `name of ${id}`,
    schemaVersion: 3,
    createdAt: 1,
    updatedAt: 1,
    formState: formValues(id, imported),
    manifestYaml: imported ? IMPORTED_YAML : "system: before\n",
    githubLink: LINK,
    layers: [
      {
        id: "layer-1",
        kind: "plan",
        title: "Planning",
        status: "open",
        turns: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  } as unknown as SavedProject;
}

const probe: {
  lifecycle: UseProjectLifecycleReturn | null;
  activeManifest: string | undefined;
  activeId: string | undefined;
} = { lifecycle: null, activeManifest: undefined, activeId: undefined };
const onViewModeChange = vi.fn();

function Harness({ initial }: { initial: ProjectConfig }) {
  const form = useForm<ProjectConfig>({ defaultValues: initial });
  const ui = useWorkspaceShellUi({ currentStepIndex: 0, viewMode: "visual" });
  const { activeWorkspace, setActiveWorkspace, clearActiveWorkspace } =
    useActiveWorkspace();
  const lifecycle = useProjectLifecycle({
    form,
    ui,
    uiState: ui.state,
    editor: {
      setSessionId: vi.fn(),
      clearSession: vi.fn(),
      setActiveWorkspace,
      clearActiveWorkspace,
    },
    totalSteps: 8,
    onGoToStep: vi.fn(),
  });
  probe.lifecycle = lifecycle;
  probe.activeManifest = activeWorkspace?.manifestYaml;
  probe.activeId = activeWorkspace?.projectId;
  return (
    <FormProvider {...form}>
      <SummaryStep
        onBack={vi.fn()}
        onGenerate={lifecycle.handleGenerate}
        canProceed
        isGenerating={lifecycle.isGenerating}
        onViewModeChange={onViewModeChange}
        errorMessage={lifecycle.generationError}
        openProjectName={lifecycle.loadedProject?.name}
      />
    </FormProvider>
  );
}

async function mount(initial: ProjectConfig, openId?: string) {
  render(
    <ActiveWorkspaceProvider>
      <Harness initial={initial} />
    </ActiveWorkspaceProvider>,
  );
  await waitFor(() =>
    assert.strictEqual(
      probe.lifecycle?.projects.length,
      store.state.projects.length,
    ),
  );
  if (openId) {
    await act(() => probe.lifecycle!.handleLoadProject(openId));
  }
}

function clickGenerate() {
  fireEvent.click(screen.getByRole("button", { name: "Generate Project" }));
  fireEvent.click(
    screen.getByRole("button", { name: "Generate & Switch to Code View" }),
  );
}

/** A generate endpoint that answers when the test says so. */
function heldFetch() {
  let answer: (body: unknown) => void = () => {};
  const fetchMock = vi.fn<typeof fetch>(
    () =>
      new Promise<Response>((resolve) => {
        answer = (body) => resolve(new Response(JSON.stringify(body)));
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    async succeed(manifest = "system: after\n") {
      await waitFor(() => assert.strictEqual(fetchMock.mock.calls.length, 1));
      await act(async () =>
        answer({ success: true, files: { "manifest.yaml": manifest } }),
      );
    },
    async fail(error: string) {
      await waitFor(() => assert.strictEqual(fetchMock.mock.calls.length, 1));
      await act(async () => answer({ success: false, error }));
    },
  };
}

const settled = () =>
  waitFor(() => assert.strictEqual(probe.lifecycle?.isGenerating, false));

describe("generating from the summary step", () => {
  beforeEach(() => {
    // jsdom has no modal dialogs.
    HTMLDialogElement.prototype.showModal = function () {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function () {
      this.removeAttribute("open");
    };
    store.state.projects = [];
    store.state.writes = 0;
    store.state.creates = 0;
    store.state.writeError = null;
    probe.lifecycle = null;
    onViewModeChange.mockReset();
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
  });
  afterEach(() => {
    cleanup();
    setActiveTenantId(null);
    vi.unstubAllGlobals();
  });

  it("generating an open project keeps its id, link and layers, and the list has the same length", async () => {
    store.state.projects = [record("a"), record("b")];
    const server = heldFetch();
    await mount(formValues("a"), "a");

    clickGenerate();
    await server.succeed();
    await settled();

    assert.strictEqual(store.state.projects.length, 2);
    assert.strictEqual(probe.lifecycle?.projects.length, 2);
    const saved = store.state.projects[0]!;
    assert.strictEqual(saved.id, "a");
    assert.strictEqual(saved.name, "name of a");
    assert.strictEqual(saved.manifestYaml, "system: after\n");
    assert.deepStrictEqual(saved.githubLink, LINK);
    assert.deepStrictEqual(saved.layers, record("a").layers);
    assert.strictEqual(store.state.creates, 0);
    assert.strictEqual(probe.activeManifest, "system: after\n");
    assert.deepStrictEqual(onViewModeChange.mock.calls, [["code"]]);
  });

  it("generating a new project adds one project", async () => {
    store.state.projects = [record("a")];
    const server = heldFetch();
    await mount(formValues("fresh"));

    clickGenerate();
    await server.succeed();
    await settled();

    assert.strictEqual(store.state.projects.length, 2);
    assert.strictEqual(store.state.creates, 1);
    assert.deepStrictEqual(store.state.projects[1], record("a"));
    assert.deepStrictEqual(onViewModeChange.mock.calls, [["code"]]);
  });

  it("a failed generation changes nothing stored and keeps the summary page, with the reason", async () => {
    store.state.projects = [record("a")];
    const server = heldFetch();
    await mount(formValues("a"), "a");

    clickGenerate();
    await server.fail("the contexts form a cycle");
    await settled();

    assert.deepStrictEqual(store.state.projects, [record("a")]);
    assert.strictEqual(onViewModeChange.mock.calls.length, 0);
    assert.strictEqual(
      screen.getByRole("alert").textContent,
      "the contexts form a cycle",
    );
  });

  it("a failed save does not switch to the code view", async () => {
    store.state.projects = [record("a")];
    const server = heldFetch();
    await mount(formValues("a"), "a");
    store.state.writeError = { kind: "StorageQuotaExceeded", message: "full" };

    clickGenerate();
    await server.succeed();
    await settled();

    assert.deepStrictEqual(store.state.projects, [record("a")]);
    assert.strictEqual(onViewModeChange.mock.calls.length, 0);
    assert.match(screen.getByRole("alert").textContent!, /Storage is full/);
    assert.strictEqual(probe.activeManifest, "system: before\n");
  });

  it.each([
    [{ kind: "Conflict", message: "stale" }, /changed while/],
    [{ kind: "Unknown", message: "Sign in required" }, /Sign in/],
  ] as const)("reports a refused save (%o)", async (error, reason) => {
    store.state.projects = [record("a")];
    const server = heldFetch();
    await mount(formValues("a"), "a");
    store.state.writeError = error;

    clickGenerate();
    await server.succeed();
    await settled();

    assert.deepStrictEqual(store.state.projects, [record("a")]);
    assert.match(screen.getByRole("alert").textContent!, reason);
  });

  it("an imported project keeps its original text byte for byte", async () => {
    store.state.projects = [record("a", true)];
    const server = heldFetch();
    await mount(formValues("a", true), "a");

    clickGenerate();
    await server.succeed("system: rewritten\n");
    await settled();

    assert.strictEqual(store.state.projects.length, 1);
    assert.strictEqual(store.state.projects[0]!.manifestYaml, IMPORTED_YAML);
    assert.strictEqual(probe.activeManifest, IMPORTED_YAML);
    assert.strictEqual(store.state.writes, 1);
  });

  it("two quick clicks make one generation and one save", async () => {
    store.state.projects = [record("a")];
    const server = heldFetch();
    await mount(formValues("a"), "a");

    let second: unknown;
    await act(async () => {
      void probe.lifecycle!.handleGenerate();
      second = probe.lifecycle!.handleGenerate();
    });
    await server.succeed();
    await settled();

    assert.deepStrictEqual(await second, { kind: "busy" });
    assert.strictEqual(server.fetchMock.mock.calls.length, 1);
    assert.strictEqual(store.state.writes, 1);
    assert.strictEqual(store.state.creates, 0);
  });

  it("switching project while it runs does not change the second project", async () => {
    store.state.projects = [record("a"), record("b")];
    const server = heldFetch();
    await mount(formValues("a"), "a");

    clickGenerate();
    await act(() => probe.lifecycle!.handleLoadProject("b"));
    await server.succeed();
    await settled();

    assert.deepStrictEqual(store.state.projects[1], record("b"));
    assert.strictEqual(
      store.state.projects[0]!.manifestYaml,
      "system: after\n",
    );
    assert.strictEqual(
      store.state.projects[0]!.formState &&
        (store.state.projects[0]!.formState as ProjectConfig).governance
          .workspaceName,
      "a",
    );
    assert.strictEqual(probe.activeId, "b");
    assert.strictEqual(probe.activeManifest, "system: before\n");
    assert.strictEqual(onViewModeChange.mock.calls.length, 0);
  });

  it("switching organisation while it runs saves nothing", async () => {
    store.state.projects = [record("a")];
    const server = heldFetch();
    await mount(formValues("a"), "a");

    clickGenerate();
    await act(async () => setActiveTenantId("org-1"));
    await server.succeed();
    await settled();

    assert.strictEqual(store.state.writes, 0);
    assert.strictEqual(store.state.creates, 0);
    assert.deepStrictEqual(store.state.projects, [record("a")]);
  });

  it("keeps an edit that was saved while it ran", async () => {
    store.state.projects = [record("a")];
    const server = heldFetch();
    await mount(formValues("a"), "a");

    clickGenerate();
    await waitFor(() =>
      assert.strictEqual(server.fetchMock.mock.calls.length, 1),
    );
    const edited = { ...record("a"), manifestYaml: "system: edited\n" };
    store.state.projects = [edited];
    await server.succeed();
    await settled();

    assert.deepStrictEqual(store.state.projects, [edited]);
    assert.match(screen.getByRole("alert").textContent!, /changed while/);
  });

  it("does not recreate a project deleted while it ran", async () => {
    store.state.projects = [record("a")];
    const server = heldFetch();
    await mount(formValues("a"), "a");

    clickGenerate();
    await waitFor(() =>
      assert.strictEqual(server.fetchMock.mock.calls.length, 1),
    );
    store.state.projects = [];
    await server.succeed();
    await settled();

    assert.deepStrictEqual(store.state.projects, []);
    assert.strictEqual(store.state.creates, 0);
    assert.match(
      screen.getByRole("alert").textContent!,
      /may have been deleted/,
    );
    assert.strictEqual(onViewModeChange.mock.calls.length, 0);
  });

  it("names the open project in the confirm dialog", async () => {
    store.state.projects = [record("a")];
    await mount(formValues("a"), "a");

    fireEvent.click(screen.getByRole("button", { name: "Generate Project" }));

    assert.ok(
      screen.getByText(
        "This replaces the generated manifest of name of a. Your other project data stays.",
      ),
    );
  });
});
