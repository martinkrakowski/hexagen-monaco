"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import type {
  LocalLLMContext,
  DomainModelId,
} from "../../../lib/llm-interfaces";
import {
  getModelPreferences,
  saveModelPreferences,
} from "./modelPreferencesStorage";
import type { GenerateWithAiErrorCode } from "../GenerateWithAi/GenerateWithAiError";
import { deriveStateFromEvent } from "./types";
import type {
  ModelSelectionFlowState,
  ModelSelectionFlowActions,
} from "./types";
import type { GenerateWithAiScreenState } from "./types";

export type {
  ModelSelectionFlowState,
  ModelSelectionFlowActions,
  GenerateWithAiScreenState,
};
export type { DomainModelId };

import { useModelDownloadActions } from "./useModelDownloadActions";
import { useModelSelectionFlowEffects } from "./useModelSelectionFlowEffects";

export function useModelSelectionFlowState(
  llmContext: LocalLLMContext,
): [ModelSelectionFlowState, ModelSelectionFlowActions] {
  const { initializeModel, cancelDownload } = llmContext;

  const [flowState, setFlowState] = useState<ModelSelectionFlowState>({
    state: "idle",
    isModelReady: false,
  });

  const hasCheckedCache = useRef(false);
  const preferences = useRef(getModelPreferences());
  const downloadIntentRef = useRef(0);

  useModelSelectionFlowEffects({
    flowState,
    setFlowState,
    llmContext,
    hasCheckedCache,
    preferences,
  });

  const { cancelModelDownload, repairModelDownload } = useModelDownloadActions({
    setFlowState,
    initializeModel,
    cancelDownload,
    downloadIntentRef,
  });

  const transitionTo = useCallback((state: GenerateWithAiScreenState) => {
    setFlowState((prev) => ({ ...prev, state }));
  }, []);

  const skipAiSetup = useCallback(() => {
    saveModelPreferences({ skipAiSetup: true });

    const nextState = deriveStateFromEvent("idle", { type: "SKIP_AI_SETUP" });

    setFlowState((prev) => ({
      ...prev,
      state: nextState,
      aiSetupSkipped: true,
    }));
  }, []);

  const setError = useCallback(
    (message: string, errorCode?: GenerateWithAiErrorCode) => {
      setFlowState((prev) => ({
        ...prev,
        state: "error",
        error: message,
        errorCode: errorCode ?? null,
      }));
    },
    [],
  );

  const clearError = useCallback(() => {
    setFlowState((prev) => ({
      ...prev,
      error: null,
      state: "idle",
    }));
  }, []);

  const retryGeneration = useCallback(() => {
    if (flowState.selectedModelId) {
      setFlowState((prev) => ({ ...prev, state: "generating", error: null }));
    } else {
      setFlowState((prev) => ({ ...prev, state: "idle", error: null }));
    }
  }, [flowState.selectedModelId]);

  const regenerateManifest = useCallback(() => {
    setFlowState((prev) => ({
      ...prev,
      state: "generating",
      error: null,
    }));
  }, []);

  const restartFromSelection = useCallback(() => {
    setFlowState((prev) => ({
      ...prev,
      state: "model_selection",
      error: null,
    }));
  }, []);

  const proceedToWizard = useCallback(() => {
    setFlowState((prev) => ({
      ...prev,
      state: "wizard_hydration",
    }));
  }, []);

  const setClarificationNeeded = useCallback(
    (
      triggers: Array<{ type: string; contextName?: string; message: string }>,
    ) => {
      setFlowState((prev) => ({
        ...prev,
        state: "clarification_needed",
        clarificationTriggers: triggers,
      }));
    },
    [],
  );

  const confirmAndContinue = useCallback(() => {
    setFlowState((prev) => ({
      ...prev,
      state: "generating",
      clarificationTriggers: null,
    }));
  }, []);

  const actions: ModelSelectionFlowActions = useMemo(
    () => ({
      transitionTo,
      skipAiSetup,
      cancelModelDownload,
      setError,
      clearError,
      retryGeneration,
      restartFromSelection,
      proceedToWizard,
      regenerateManifest,
      repairModelDownload,
      setClarificationNeeded,
      confirmAndContinue,
    }),
    [
      transitionTo,
      skipAiSetup,
      cancelModelDownload,
      setError,
      clearError,
      retryGeneration,
      restartFromSelection,
      proceedToWizard,
      regenerateManifest,
      repairModelDownload,
      setClarificationNeeded,
      confirmAndContinue,
    ],
  );

  return [flowState, actions];
}
