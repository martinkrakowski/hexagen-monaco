import React from "react";
import { describe, it, vi, afterEach } from "vitest";
import assert from "node:assert/strict";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("../GovernanceAssistantPanel", () => ({
  GovernanceAssistantPanel: () => null,
}));
vi.mock("../architecture-modification", () => ({
  ArchitectureModificationPanel: () => null,
}));
vi.mock("../hooks/useGovernanceData", () => ({
  useGovernanceData: () => ({
    data: { violations: [], suggestions: [] },
    isLoading: false,
    refresh: vi.fn(),
  }),
}));
vi.mock("../../workspace-shell/contexts/WizardLifecycleContext", () => ({
  useWizardData: () => ({}),
}));
vi.mock("@/contexts/ActiveWorkspaceContext", () => ({
  useActiveWorkspace: () => ({ activeWorkspace: null }),
}));

import { GovernancePanelWrapper } from "../GovernancePanelWrapper";

afterEach(cleanup);

describe("GovernancePanelWrapper", () => {
  it("offers Q&A and no Modify tab while architecture editing is off", () => {
    render(<GovernancePanelWrapper currentStepIndex={0} />);

    assert.ok(screen.getByRole("tab", { name: "Q&A" }));
    // A count, not the element: formatting a DOM node on failure is very costly.
    assert.equal(screen.queryAllByRole("tab", { name: "Modify" }).length, 0);
  });
});
