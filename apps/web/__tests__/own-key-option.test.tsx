import React from "react";
import { describe, it, expect, beforeAll } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import {
  ModelSettingsPanel,
  OWN_KEY_OPTION,
  setHardwareProfiler,
} from "@hexagen/model-settings";
import { ModelSetupPrompt } from "../features/manifest-generation/GenerateWithAi/ModelSetupPrompt";
import { FreeTierModelModalView } from "../app/lib/free-tier/FreeTierModelModal";

/**
 * The own-key option is off. These tests change together with the constant.
 * Each "absent" check has a twin that renders the same thing with the option
 * on, so it cannot pass because it looks for the wrong thing.
 */
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
  setHardwareProfiler(() => ({
    profile: async () => ({
      success: false as const,
      error: new Error("none"),
    }),
  }));
});

const noop = () => {};

const panel = (ownKeyOption?: boolean) => (
  <ModelSettingsPanel
    ownKeyOption={ownKeyOption}
    tiers={[]}
    currentModelId={null}
    currentModelDisplayName={null}
    selectedModelId={null}
    loadedModel={null}
    recommendedModelId={null}
    cacheStatusMap={new Map()}
    totalCached={0}
    totalCachedSize={0}
    confirmDeleteId={null}
    pendingSwitchId={null}
    isLoading={false}
    isSwitching={false}
    isDeleting={false}
    error={null}
    downloadingModelId={null}
    downloadProgress={0}
    hasServerApiKey={false}
    onSelectModel={noop}
    onRequestDelete={noop}
    onConfirmDelete={noop}
    onCancelDelete={noop}
    onConfirmSwitch={noop}
    onCancelSwitch={noop}
  />
);

const spent = { allowed: false, used: 1, limit: 1, remaining: 0, resetAt: 0 };

const dialog = (ownKeyOption?: boolean) => (
  <FreeTierModelModalView
    ownKeyOption={ownKeyOption}
    open
    hasLocalModel={false}
    webLLMReady={false}
    quota={{ generation: spent, chat: spent }}
    onClose={noop}
    onUseWebLLM={noop}
    onUseFreeTier={noop}
    onOpenModels={noop}
  />
);

const prompt = (ownKeyOption?: boolean) => (
  <ModelSetupPrompt ownKeyOption={ownKeyOption} onSetupModel={noop} />
);

const card = () => screen.queryByTestId("own-key-card");
const text = () => {
  const shown = document.body.textContent!.replace(/\s+/g, " ");
  expect(shown.length).toBeGreaterThan(0);
  return shown;
};

describe("the own-key option is off", () => {
  it("the option is off", () => {
    expect(OWN_KEY_OPTION).toBe(false);
  });

  it("the settings panel has no card", () => {
    render(panel());
    expect(card()).toBeNull();
    cleanup();
    render(panel(true));
    expect(card()).not.toBeNull();
    // population-guard: `text` asserts that something is rendered
    expect(text()).not.toMatch(/GPT|Anthropic|coming soon/);
  });

  it("the free-tier dialog has no own-key card and no mention of an own key", () => {
    render(dialog());
    expect(card()).toBeNull();
    // population-guard: `text` asserts that something is rendered
    expect(text()).not.toMatch(/own (api )?key/i);
    cleanup();
    render(dialog(true));
    expect(card()).not.toBeNull();
    expect(text()).toContain("chat with your own key below");
  });

  it("the setup prompt names local generation only", () => {
    render(prompt());
    expect(text()).toContain("Enable local generation with WebLLM");
    // population-guard: `text` asserts that something is rendered
    expect(text()).not.toMatch(/key|cloud|BYOK/i);
    cleanup();
    render(prompt(true));
    expect(text()).toContain("works for chat only, not for generation");
  });
});
