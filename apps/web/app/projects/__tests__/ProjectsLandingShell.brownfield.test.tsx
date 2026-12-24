import React from "react";
import { describe, it, vi, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const h = vi.hoisted(() => ({
  push: vi.fn(),
  clear: vi.fn(),
  projects: [] as Array<Record<string, unknown>>,
  shared: {} as Record<string, "read" | "write">,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: h.push }) }));
vi.mock("@/hooks/useSavedProjects", () => ({
  useSavedProjects: () => ({
    projects: h.projects,
    isLoading: false,
    deleteProject: vi.fn(),
    renameProject: vi.fn(),
    projectSharing: () => null,
    sharedAccess: (id: string) => h.shared[id] ?? null,
  }),
}));
vi.mock("@/contexts/ActiveWorkspaceContext", () => ({
  useActiveWorkspace: () => ({ clearActiveWorkspace: h.clear }),
}));
vi.mock("@/ProjectsShell", () => ({
  ProjectsShell: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock("@/landing/ProjectCardGrid", () => ({
  ProjectCardGrid: ({
    projects,
    onLoadProject,
  }: {
    projects: Array<{ id: string; name: string }>;
    onLoadProject: (id: string) => void;
  }) => (
    <>
      {projects.map((p) => (
        <button key={p.id} onClick={() => onLoadProject(p.id)}>
          open {p.name}
        </button>
      ))}
    </>
  ),
}));

import { ProjectsLandingShell } from "../ProjectsLandingShell";

describe("ProjectsLandingShell — opening a card", () => {
  beforeEach(() => {
    h.push.mockReset();
    h.shared = {};
    h.projects = [
      { id: "wb 1", name: "Workbook", mode: "brownfield" },
      { id: "gf-1", name: "Green" },
      { id: "gf-2", name: "ExplicitGreen", mode: "greenfield" },
    ];
  });

  it("routes a brownfield workbook to the viewer, never the wizard", async () => {
    render(<ProjectsLandingShell />);
    await userEvent.click(screen.getByText("open Workbook"));
    assert.deepEqual(h.push.mock.calls, [
      ["/projects/brownfield?project=wb%201"],
    ]);
  });

  it("keeps routing greenfield projects (mode absent or explicit) to the wizard", async () => {
    render(<ProjectsLandingShell />);
    await userEvent.click(screen.getByText("open Green"));
    await userEvent.click(screen.getByText("open ExplicitGreen"));
    assert.deepEqual(h.push.mock.calls, [
      ["/wizard/1?project=gf-1"],
      ["/wizard/1?project=gf-2"],
    ]);
  });

  it("lists a shared project apart from the user's own, with no other action", async () => {
    h.shared = { "gf-1": "read", "gf-2": "write" };
    render(<ProjectsLandingShell />);
    const section = screen.getByRole("region", { name: "Shared with me" });
    assert.deepEqual(
      within(section)
        .getAllByRole("button")
        .map((button) => button.textContent),
      ["Green", "ExplicitGreen"],
    );
    assert.ok(within(section).getByText("Can view"));
    assert.ok(within(section).getByText("Can edit"));
    assert.equal(screen.queryByText("open Green"), null);
    await userEvent.click(within(section).getByText("Green"));
    assert.deepEqual(h.push.mock.calls, [["/wizard/1?project=gf-1"]]);
  });

  it("shows no shared group when nothing is shared", () => {
    render(<ProjectsLandingShell />);
    assert.equal(screen.queryByText("Shared with me"), null);
  });
});
