import React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { STEP_QUESTIONS } from "@hexagen/prompt-compiler";
import type { Violation, AISuggestion } from "@hexagen/prompt-compiler";

vi.mock("@/lib/local-llm-context", () => ({
  useLocalLLMConfig: () => ({
    engineState: {
      status: "ready",
      loadedModelId: null,
      autoLoading: false,
      progress: 0,
      errorMessage: null,
    },
    loadedModel: null,
    initializeModel: vi.fn(),
    cancelDownload: vi.fn(),
    enterRequiresModel: vi.fn(),
    clearError: vi.fn(),
    switchModel: vi.fn(),
    deleteCachedModel: vi.fn(),
    hasModelInCache: vi.fn(),
    hasAnyCachedModel: vi.fn(),
    returnToModelSettings: vi.fn(),
    resetLocalAIConfig: vi.fn(),
  }),
  useLocalLLMStreaming: () => ({
    messages: [],
    isStreaming: false,
    sendMessage: vi.fn(),
    sendGovernanceMessage: vi.fn(),
    sendStructuredPrompt: vi.fn(),
  }),
}));

vi.mock("@/lib/vault-context", () => ({
  useSecretVault: () => ({}),
  SecretVaultProvider: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));

// A plain browser store by default; one test replaces it.
const persistence = vi.hoisted(() => ({ port: {} as object }));
vi.mock("@/lib/wire", () => ({
  getChatPersistence: () => persistence.port,
  hasServerLLMAccessKey: () => true,
}));

// The offer is controlled per-test via this hoisted mock function.
const offerMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/local-llm/useStoredChatHistoryOffer", () => ({
  useStoredChatHistoryOffer: () => offerMock(),
}));

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

const wizardData = {
  governance: { workspaceName: "test-ws" },
  boundedContexts: [],
  externalContexts: [],
  peerMappings: [],
  addOnsAnswers: {},
};

const violation: Violation = {
  id: "v-1",
  type: "error",
  message: "Context 'billing' has no inbound port",
  severity: "HIGH",
};

const suggestion: AISuggestion = {
  id: "s-1",
  message: "Split 'billing' into payments and invoicing",
  confidence: 0.8,
  category: "context-split",
};

import { GovernanceAssistantPanel } from "../GovernanceAssistantPanel/GovernanceAssistantPanel";

describe("GovernanceAssistantPanel — stored chat history notice", () => {
  it("does not render the notice when the offer is null", async () => {
    offerMock.mockReturnValue(null);

    const { container } = render(
      <GovernanceAssistantPanel
        wizardData={wizardData}
        currentStepIndex={0}
        violations={[violation]}
        suggestions={[suggestion]}
        onRefresh={() => {}}
        isLoading={false}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    // population-guard: the offer is null, so the notice must be absent.
    expect(container.textContent).not.toContain("Stored assistant messages");
  });

  it("renders the notice when the offer is non-null", async () => {
    const download = vi.fn();
    const discard = vi.fn();
    offerMock.mockReturnValue({
      count: 3,
      error: null,
      download,
      discard,
    });

    const { container } = render(
      <GovernanceAssistantPanel
        wizardData={wizardData}
        currentStepIndex={0}
        violations={[violation]}
        suggestions={[suggestion]}
        onRefresh={() => {}}
        isLoading={false}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(container.textContent).toContain("Stored assistant messages");
    expect(container.textContent).toContain(
      "This browser holds 3 assistant messages",
    );

    // Click each button and assert the offer's handler is invoked
    const downloadBtn = screen.getByText("Download");
    const discardBtn = screen.getByText("Discard");
    downloadBtn.click();
    discardBtn.click();

    expect(download).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it("says so while the open conversation is kept on this device only", async () => {
    offerMock.mockReturnValue(null);
    const listeners = new Set<() => void>();
    let kept = true;
    const asked: string[] = [];
    persistence.port = {
      loadGovernanceThread: async () => ({
        success: true,
        value: [{ id: "e1", questionLabel: "q", answer: "a" }],
      }),
      saveGovernanceThread: async () => ({ success: true, value: undefined }),
      isKeptOnThisDeviceOnly: (contextKey: string) => {
        asked.push(contextKey);
        return kept;
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const title = "This conversation was changed on another device";
    const question = STEP_QUESTIONS.workspace_governance?.[0]?.label ?? "";

    const { container, unmount } = render(
      <GovernanceAssistantPanel
        wizardData={wizardData}
        currentStepIndex={0}
        violations={[]}
        suggestions={[]}
        onRefresh={() => {}}
        isLoading={false}
      />,
    );
    // population-guard: no conversation is open yet, so nothing is said.
    expect(container.textContent).toContain(question);
    expect(container.textContent).not.toContain(title);

    fireEvent.click(screen.getByText(question));
    await waitFor(() => expect(container.textContent).toContain(title));
    expect(asked[0]).toMatch(/^unsaved-step:workspace_governance:q:/);

    act(() => {
      kept = false;
      for (const listener of listeners) listener();
    });
    expect(container.textContent).not.toContain(title);

    unmount();
    expect(listeners.size).toBe(0);
    persistence.port = {};
  });

  it("wrapper has h-full flex flex-col, and the Q&A container has flex-1 min-h-0 (layout structural stand-in)", async () => {
    offerMock.mockReturnValue(null);

    const { container } = render(
      <GovernanceAssistantPanel
        wizardData={wizardData}
        currentStepIndex={0}
        violations={[violation]}
        suggestions={[suggestion]}
        onRefresh={() => {}}
        isLoading={false}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Structural stand-in for a layout check: jsdom cannot measure layout,
    // so we assert the classes that make it correct. The outer wrapper
    // establishes a full-height flex column; the Q&A container gets the
    // remaining space with min-h-0 so overflow can scroll under Tabs.Content.
    const wrapper = container.querySelector(".h-full.flex.flex-col");
    expect(wrapper).toBeTruthy();

    const qaContainer = container.querySelector(".flex-1.min-h-0");
    expect(qaContainer).toBeTruthy();
  });
});
