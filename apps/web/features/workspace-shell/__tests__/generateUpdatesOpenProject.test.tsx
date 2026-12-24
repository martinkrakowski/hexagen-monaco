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
import { useFormContext, type UseFormReturn } from "react-hook-form";
import type { ProjectConfig } from "@hexagen/project-configuration";
import {
  SAVED_PROJECT_SCHEMA_VERSION,
  type PersistenceError,
  type SavedProject,
} from "@hexagen/shared";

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
vi.mock("next-auth/jwt", () => ({
  getToken: vi.fn(async () => ({ sub: "user-1" })),
}));
vi.mock("next/navigation", () => ({
  useParams: () => ({ step: "6" }),
  usePathname: () => "/wizard/6",
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("../ProjectWorkspace", async () => {
  const { useActiveWorkspace } =
    await import("@/contexts/ActiveWorkspaceContext");
  return {
    ProjectWorkspace: () => (
      <p>opened: {useActiveWorkspace().activeWorkspace?.name}</p>
    ),
  };
});

import { ActiveWorkspaceProvider } from "../../../app/contexts/ActiveWorkspaceContext";
import { setActiveTenantId } from "../../../app/lib/active-tenant";
import { emptyFormValues } from "@/project-config-presets";
import type { UseProjectLifecycleReturn } from "../hooks/useProjectLifecycle";
import type { UseEditorSessionReturn } from "../hooks/useEditorSession";
import {
  WizardLifecycleProvider,
  WizardStepFormProvider,
  useWizardLifecycleContext,
} from "../contexts/WizardLifecycleContext";
import { useWorkspaceShellUi } from "../hooks/useWorkspaceShellUi";
import { useActiveWorkspace } from "@/contexts/ActiveWorkspaceContext";
import { WizardStepRouter } from "../../project-wizard/WizardStepRouter";
import { stepIndexById, wizardSteps } from "../../project-wizard/config";
import type { ViewMode } from "@/types/view-mode";
import { POST as generateRoute } from "../../../app/api/generate/route";
import { NextRequest } from "next/server";
import WizardLayout from "../../../app/wizard/layout";

const MANIFEST = ".architecture/manifest.yaml";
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
  form: UseFormReturn<ProjectConfig> | null;
  editedFiles: Record<string, string>;
  activeManifest: string | undefined;
  activeId: string | undefined;
} = {
  lifecycle: null,
  form: null,
  editedFiles: {},
  activeManifest: undefined,
  activeId: undefined,
};
const onViewModeChange = vi.fn();

function Probe() {
  probe.lifecycle = useWizardLifecycleContext();
  probe.form = useFormContext<ProjectConfig>();
  return null;
}

function Harness({ viewMode }: { viewMode: ViewMode }) {
  const summary = stepIndexById("summary");
  const ui = useWorkspaceShellUi({ currentStepIndex: summary, viewMode });
  const { activeWorkspace, setActiveWorkspace, clearActiveWorkspace } =
    useActiveWorkspace();
  probe.activeManifest = activeWorkspace?.manifestYaml;
  probe.activeId = activeWorkspace?.projectId;
  return (
    <WizardLifecycleProvider
      ui={ui}
      uiState={ui.state}
      editor={
        {
          setSessionId: vi.fn(),
          clearSession: vi.fn(),
          setActiveWorkspace,
          clearActiveWorkspace,
        } as unknown as UseEditorSessionReturn
      }
      totalSteps={wizardSteps.length}
      onGoToStep={vi.fn()}
    >
      <WizardStepFormProvider>
        <Probe />
        <WizardStepRouter
          currentStepIndex={summary}
          totalSteps={wizardSteps.length}
          onViewModeChange={onViewModeChange}
          viewMode={viewMode}
          editedFiles={probe.editedFiles}
          editedFilesProjectId={activeWorkspace?.projectId ?? null}
          activeContextId=""
          activeMappingId=""
          onContextSelect={vi.fn()}
          onMappingSelect={vi.fn()}
        />
      </WizardStepFormProvider>
    </WizardLifecycleProvider>
  );
}

async function mount(
  initial: ProjectConfig,
  openId?: string,
  viewMode: ViewMode = "visual",
) {
  render(
    <ActiveWorkspaceProvider>
      <Harness viewMode={viewMode} />
    </ActiveWorkspaceProvider>,
  );
  await waitFor(() =>
    assert.strictEqual(
      probe.lifecycle?.projects.length,
      store.state.projects.length,
    ),
  );
  await act(async () => probe.form!.reset(initial));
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
        answer({ success: true, files: { [MANIFEST]: manifest } }),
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
  probe.form = null;
  probe.editedFiles = {};
  onViewModeChange.mockReset();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  setActiveTenantId(null);
  vi.unstubAllGlobals();
});

describe("generating from the summary step", () => {
  it("shows the server's message when the daily limit is reached", async () => {
    const message = "You've reached the free-tier daily limit of 50.";
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ error: message }), { status: 429 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await mount(formValues("new"));
    clickGenerate();
    await waitFor(() =>
      assert.strictEqual(screen.getByRole("alert").textContent, message),
    );
    assert.strictEqual(fetchMock.mock.calls.length, 1);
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

  // The real route and generator answer here, so the file names are theirs.
  it.each([["an open"], ["a new"]])(
    "stores the manifest the generator writes for %s project",
    async (kind) => {
      store.state.projects = [record("a")];
      let files: Record<string, string> = {};
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init: RequestInit) => {
          const response = await generateRoute(
            new NextRequest("http://localhost/api/generate", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: init.body as string,
            }),
          );
          files = (await response.clone().json()).files;
          return response;
        }),
      );
      await mount(formValues("a"), kind === "an open" ? "a" : undefined);

      clickGenerate();
      await waitFor(
        () => assert.strictEqual(onViewModeChange.mock.calls.length, 1),
        {
          timeout: 20_000,
        },
      );

      const saved = store.state.projects[0]!;
      assert.ok(files[MANIFEST]?.includes("billing"));
      assert.strictEqual(saved.manifestYaml, files[MANIFEST]);
    },
    30_000,
  );

  it("does not overwrite a save made elsewhere after the form was loaded", async () => {
    store.state.projects = [record("a")];
    const server = heldFetch();
    await mount(formValues("a"), "a");
    const theirs = { ...record("a"), manifestYaml: "system: theirs\n" };
    store.state.projects = [theirs];

    clickGenerate();
    await server.succeed();
    await settled();

    assert.deepStrictEqual(store.state.projects, [theirs]);
    assert.match(screen.getByRole("alert").textContent!, /somewhere else/);
    assert.strictEqual(onViewModeChange.mock.calls.length, 0);
  });

  it("generates after this page's own autosave", async () => {
    store.state.projects = [record("a")];
    const server = heldFetch();
    await mount(formValues("a"), "a");
    await act(async () => {
      probe.form!.setValue("governance.workspaceName", "renamed");
      await probe.lifecycle!.handleNext();
    });

    clickGenerate();
    await server.succeed();
    await settled();

    assert.strictEqual(
      store.state.projects[0]!.manifestYaml,
      "system: after\n",
    );
    assert.strictEqual(screen.queryByRole("alert"), null);
  });

  it("lists the edited files that stay in place", async () => {
    store.state.projects = [record("a")];
    probe.editedFiles = { "src/b.ts": "2", "README.md": "1" };
    await mount(formValues("a"), "a");

    fireEvent.click(screen.getByRole("button", { name: "Generate Project" }));

    assert.deepStrictEqual(
      screen
        .getAllByRole("listitem")
        .map((item) => item.textContent)
        .filter((text) => text === "README.md" || text === "src/b.ts"),
      ["README.md", "src/b.ts"],
    );
  });

  it("leaves the code view open when it is already shown", async () => {
    store.state.projects = [record("a")];
    const server = heldFetch();
    await mount(formValues("a"), "a", "code");

    clickGenerate();
    await server.succeed();
    await settled();

    assert.strictEqual(store.state.writes, 1);
    assert.strictEqual(onViewModeChange.mock.calls.length, 0);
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
    [{ kind: "Conflict", message: "stale" }, /somewhere else/],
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
    assert.match(screen.getByRole("alert").textContent!, /somewhere else/);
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

const openCopyDialog = () =>
  fireEvent.click(screen.getByRole("button", { name: "Save as copy" }));

const nameField = () =>
  screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;

async function confirmCopy() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save copy" }));
  });
}

async function saveCopy() {
  openCopyDialog();
  await confirmCopy();
}

/** The one stored project that is none of the given ids. */
function copyOf(...known: string[]): SavedProject {
  const rest = store.state.projects.filter((p) => !known.includes(p.id));
  assert.strictEqual(rest.length, 1);
  return rest[0]!;
}

const addressProject = () =>
  new URLSearchParams(window.location.search).get("project");

const workspaceNameOf = (project: SavedProject) =>
  (project.formState as ProjectConfig).governance.workspaceName;

describe("saving a project as a copy", () => {
  async function openSource(imported = false) {
    const source = {
      ...record("a", imported),
      githubPublishPrefs: { mode: "scaffold" as const, remember: true },
    };
    store.state.projects = [source];
    await mount(formValues("a", imported), "a");
    return structuredClone(source);
  }

  it("the copy has no GitHub link and the source keeps its own", async () => {
    const source = await openSource();

    await saveCopy();

    const copy = copyOf("a");
    assert.strictEqual(copy.name, "name of a (copy)");
    assert.strictEqual(copy.githubLink, undefined);
    assert.strictEqual(copy.githubPublishPrefs, undefined);
    assert.deepStrictEqual(copy.layers, source.layers);
    assert.deepStrictEqual(copy.formState, source.formState);
    assert.strictEqual(copy.manifestYaml, source.manifestYaml);
    assert.ok(copy.createdAt > source.createdAt);
    assert.deepStrictEqual(store.state.projects[1], source);
  });

  it("changing the copy does not change the source", async () => {
    const source = await openSource();
    await saveCopy();

    await act(async () => {
      probe.form!.setValue("governance.workspaceName", "changed");
      await probe.lifecycle!.handleNext();
    });

    await waitFor(() =>
      assert.strictEqual(workspaceNameOf(copyOf("a")), "changed"),
    );
    assert.deepStrictEqual(store.state.projects[1], source);
  });

  it("takes an unsaved change into the copy and leaves the source as last saved", async () => {
    const source = await openSource();
    await act(async () =>
      probe.form!.setValue("governance.workspaceName", "unsaved"),
    );

    openCopyDialog();
    assert.ok(
      screen.getByText(
        /Unsaved changes on this page go into the copy\. name of a stays as last saved\./,
      ),
    );
    await confirmCopy();

    const copy = copyOf("a");
    assert.strictEqual(workspaceNameOf(copy), "unsaved");
    assert.match(copy.manifestYaml, /unsaved/);
    assert.deepStrictEqual(store.state.projects[1], source);
  });

  it("the address and the page show the copy after saving", async () => {
    await openSource();

    await saveCopy();

    const copy = copyOf("a");
    assert.strictEqual(addressProject(), copy.id);
    assert.strictEqual(probe.activeId, copy.id);
    assert.strictEqual(probe.lifecycle?.loadedProject?.id, copy.id);
    assert.strictEqual(screen.queryByRole("textbox", { name: "Name" }), null);
  });

  it("a reload opens the copy", async () => {
    await openSource();
    await saveCopy();
    cleanup();
    window.localStorage.clear();

    render(
      <ActiveWorkspaceProvider>
        <WizardLayout>{null}</WizardLayout>
      </ActiveWorkspaceProvider>,
    );

    assert.ok(await screen.findByText("opened: name of a (copy)"));
  });

  it("copying twice gives two different names", async () => {
    await openSource();
    await saveCopy();
    const first = copyOf("a");
    await act(() => probe.lifecycle!.handleLoadProject("a"));

    await saveCopy();

    assert.strictEqual(copyOf("a", first.id).name, "name of a (copy 2)");
  });

  it("numbers a copy of a copy from the first name", async () => {
    await openSource();
    await saveCopy();
    const first = copyOf("a");

    await saveCopy();

    assert.strictEqual(copyOf("a", first.id).name, "name of a (copy 2)");
  });

  it("uses the name the person typed", async () => {
    await openSource();

    openCopyDialog();
    fireEvent.change(nameField(), { target: { value: "  Second shop  " } });
    await confirmCopy();

    assert.strictEqual(copyOf("a").name, "Second shop");
  });

  it("an imported project copies byte for byte", async () => {
    const source = await openSource(true);
    await act(async () =>
      probe.form!.setValue("governance.workspaceName", "unsaved"),
    );

    await saveCopy();

    const copy = copyOf("a");
    const form = structuredClone(source.formState) as ProjectConfig;
    form.governance.workspaceName = "unsaved";
    assert.notStrictEqual(copy.id, source.id);
    assert.deepStrictEqual(copy, {
      id: copy.id,
      name: "name of a (copy)",
      schemaVersion: SAVED_PROJECT_SCHEMA_VERSION,
      createdAt: copy.createdAt,
      updatedAt: copy.createdAt,
      formState: form,
      manifestYaml: IMPORTED_YAML,
      layers: source.layers,
    });
  });

  it("takes the manifest of the form while its autosave is still being written", async () => {
    await openSource();
    const update = store.port.updateProjectRecord;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Writes wait; a read hands the record back unchanged and passes.
    store.port.updateProjectRecord = async (id, updater) => {
      const current = store.state.projects.find((p) => p.id === id)!;
      if (updater(current) !== current) await held;
      return update(id, updater);
    };

    try {
      await act(async () => {
        probe.form!.setValue("governance.workspaceName", "newer");
        await probe.lifecycle!.handleNext();
      });
      await saveCopy();

      const copy = copyOf("a");
      assert.strictEqual(workspaceNameOf(copy), "newer");
      assert.match(copy.manifestYaml, /newer/);
    } finally {
      store.port.updateProjectRecord = update;
      await act(async () => release());
    }
  });

  it.each([
    ["a wizard", false],
    ["an imported", true],
  ])(
    "keeps form and manifest together when %s source was saved elsewhere",
    async (_kind, imported) => {
      await openSource(imported);
      store.state.projects = [
        {
          ...record("a", imported),
          formState: formValues("theirs", imported) as unknown as Record<
            string,
            unknown
          >,
          manifestYaml: "system: theirs\n",
        },
      ];

      await saveCopy();

      const copy = copyOf("a");
      assert.strictEqual(workspaceNameOf(copy), "a");
      if (imported) assert.strictEqual(copy.manifestYaml, IMPORTED_YAML);
      else {
        assert.doesNotMatch(copy.manifestYaml, /theirs/);
        assert.match(copy.manifestYaml, /billing/);
      }
    },
  );

  it("a failed copy leaves the source open and unchanged", async () => {
    const source = await openSource();
    const create = store.port.createProjectRecord;
    store.port.createProjectRecord = async () =>
      ({
        success: false,
        error: { kind: "StorageQuotaExceeded", message: "full" },
      }) as unknown as Awaited<ReturnType<typeof create>>;

    try {
      await saveCopy();
    } finally {
      store.port.createProjectRecord = create;
    }

    assert.match(screen.getByRole("alert").textContent!, /Storage is full/);
    assert.deepStrictEqual(store.state.projects, [source]);
    assert.strictEqual(probe.lifecycle?.projects.length, 1);
    assert.strictEqual(probe.lifecycle?.loadedProject?.id, "a");
    assert.strictEqual(probe.activeId, "a");
    assert.strictEqual(addressProject(), "a");
  });

  it("names the organisation the copy goes into", async () => {
    store.state.projects = [record("a")];
    setActiveTenantId("org-1");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              orgs: [{ id: "org-1", name: "Acme", slug: "acme" }],
            }),
          ),
      ),
    );
    await mount(formValues("a"), "a");

    openCopyDialog();

    assert.ok(await screen.findByText(/The copy is saved in Acme\./));
  });

  it("saves nothing if the organisation changed while the dialog was open", async () => {
    await openSource();
    openCopyDialog();
    await act(async () => setActiveTenantId("org-1"));

    await confirmCopy();

    assert.strictEqual(store.state.creates, 0);
    assert.match(
      screen.getByRole("alert").textContent!,
      /organisation changed/,
    );
  });

  it("saves nothing if the organisation changes while the source is read", async () => {
    await openSource();
    const update = store.port.updateProjectRecord;
    store.port.updateProjectRecord = async (id, updater) => {
      const result = await update(id, updater);
      setActiveTenantId("org-1");
      return result;
    };

    try {
      await saveCopy();
    } finally {
      store.port.updateProjectRecord = update;
    }

    assert.strictEqual(store.state.creates, 0);
    assert.match(
      screen.getByRole("alert").textContent!,
      /organisation changed/,
    );
  });

  it("offers no copy before there is a project on the page", async () => {
    await mount(formValues("fresh"));

    assert.strictEqual(
      screen.queryByRole("button", { name: "Save as copy" }),
      null,
    );
  });
});
