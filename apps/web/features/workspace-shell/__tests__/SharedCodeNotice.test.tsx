import assert from "node:assert/strict";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { SharedAccess } from "../../../app/lib/adapters/shared-projects.adapter";
import { SharedCodeNotice } from "../SharedCodeNotice";
import { ProjectWorkspace } from "../ProjectWorkspace";

const state = vi.hoisted(() => ({
  access: new Map<string, string>(),
  activeProjectId: null as string | null,
  unconfirmed: false,
  notSaving: false,
  nothing: () => null,
  through: ({ children }: { children?: unknown }) => children,
}));

vi.mock("../../../app/hooks/useSavedProjects", () => ({
  useSavedProjects: () => ({
    sharedAccess: (id: string) => state.access.get(id) ?? null,
  }),
}));

// Everything else of the workspace, so that only its notices render.
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));
vi.mock("../hooks/useEditorSession", () => ({
  useEditorSession: () => ({
    activeWorkspace: { projectId: state.activeProjectId },
    unconfirmed: state.unconfirmed,
    notSaving: state.notSaving,
    editedFiles: {},
  }),
}));
vi.mock("../hooks/useWorkspaceShellUi", () => ({
  useWorkspaceShellUi: () => ({
    state: { kind: "genesis" },
    dialog: { kind: "none" },
  }),
}));
vi.mock("../contexts/WizardLifecycleContext", () => ({
  WizardLifecycleProvider: state.through,
  WizardStepFormProvider: state.through,
}));
vi.mock("@/contexts/ExportContext", () => ({
  ExportProvider: state.through,
}));
vi.mock("@/contexts/EditorGuardContext", () => ({
  EditorGuardProvider: state.through,
  useEditorGuard: () => ({ hasUnsavedChanges: false }),
}));
vi.mock("../ResizableLayout", () => ({ ResizableLayout: state.nothing }));
vi.mock("../Header", () => ({ Header: state.nothing }));
vi.mock("../WorkspaceConflictNotice", () => ({
  WorkspaceConflictNotice: state.nothing,
}));
vi.mock("../NewProjectConfirmDialog", () => ({
  NewProjectConfirmDialog: state.nothing,
}));
vi.mock("../UnsavedEditorChangesDialog", () => ({
  UnsavedEditorChangesDialog: state.nothing,
}));
vi.mock("../ReloadGuard", () => ({ ReloadGuard: state.nothing }));
vi.mock("../ArchitecturePreviewPane", () => ({
  ArchitecturePreviewPane: state.nothing,
}));
vi.mock("../../governance-assistant/GovernancePanelWrapper", () => ({
  GovernancePanelWrapper: state.nothing,
}));
vi.mock("../../project-wizard/WizardStepRouter", () => ({
  WizardStepRouter: state.nothing,
}));
vi.mock("../../project-wizard/config", () => ({ wizardSteps: [] }));
vi.mock("../../project-wizard/contexts/SelectedAddOnsContext", () => ({
  SelectedAddOnsProvider: state.through as (p: {
    children?: ReactNode;
  }) => ReactNode,
}));
vi.mock("../plan-phase/PhaseToggle", () => ({ PhaseToggle: state.nothing }));
vi.mock("../plan-phase/PlanPhaseView", () => ({
  PlanPhaseView: state.nothing,
}));
vi.mock("../plan-phase/DerivedFromPlanLink", () => ({
  DerivedFromPlanLink: state.nothing,
}));

const TITLE = "Code edits stay in this browser";
const notice = () => screen.queryByText(TITLE);
const give = (id: string, access: SharedAccess) => state.access.set(id, access);

beforeEach(() => {
  state.access.clear();
  state.activeProjectId = null;
  state.unconfirmed = false;
  state.notSaving = false;
});
afterEach(cleanup);

describe("SharedCodeNotice", () => {
  it("shows for a project shared for editing", () => {
    give("p1", "write");
    render(<SharedCodeNotice projectId="p1" />);
    assert.ok(notice());
    assert.ok(screen.queryByRole("button") === null);
  });

  it.each([
    ["a project shared for viewing", "p-read"],
    ["a project that is not shared", "p-own"],
    ["no open project", null],
  ])("shows nothing for %s", (_, projectId) => {
    give("p-read", "read");
    give("p1", "write");
    const view = render(<SharedCodeNotice projectId={projectId} />);
    assert.equal(view.container.textContent, "");
  });

  it("appears on the render after the access becomes known", () => {
    const view = render(<SharedCodeNotice projectId="p1" />);
    assert.ok(notice() === null);
    give("p1", "write");
    view.rerender(<SharedCodeNotice projectId="p1" />);
    assert.ok(notice());
  });

  it("goes away when another project is opened", () => {
    give("p1", "write");
    const view = render(<SharedCodeNotice projectId="p1" />);
    assert.ok(notice());
    view.rerender(<SharedCodeNotice projectId="p2" />);
    assert.ok(notice() === null);
  });

  const openWorkspace = () => {
    give("p1", "write");
    state.activeProjectId = "p1";
    render(
      <ProjectWorkspace
        currentStepIndex={0}
        viewMode="visual"
        phase="architecture"
        onPhaseChange={() => {}}
        onViewModeChange={() => {}}
        onCloseMiddlePanel={() => {}}
        onCloseRightPanel={() => {}}
        onGoToStep={() => {}}
      />,
    );
  };

  it("is mounted in the workspace for the active project", () => {
    openWorkspace();
    assert.ok(notice());
  });

  it.each([
    [
      "changes are not being saved",
      "notSaving",
      "Your changes are not being saved",
    ],
    ["the sign-in is being checked", "unconfirmed", "Checking your sign-in"],
  ] as const)("is hidden in the workspace while %s", (_, flag, other) => {
    state[flag] = true;
    openWorkspace();
    assert.ok(screen.getByText(other));
    assert.ok(notice() === null);
  });
});
