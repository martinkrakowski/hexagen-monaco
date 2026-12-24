import type { DomainModelId } from "../../../lib/llm-interfaces";
import type { GenerateWithAiErrorCode } from "../GenerateWithAi/GenerateWithAiError";
import {
  transitionState,
  type GenerateWithAiScreenState,
  type ModelSelectionEvent,
} from "./model-selection-state-machine";

export type { GenerateWithAiScreenState };
export type { DomainModelId };

export interface ModelSelectionFlowState {
  state: GenerateWithAiScreenState;
  error?: string | null;
  errorCode?: GenerateWithAiErrorCode | null;
  aiSetupSkipped?: boolean;
  selectedModelId?: DomainModelId | null;
  generationProgress?: number;
  isModelReady?: boolean;
  /**
   * True when the remembered local model was NOT resumed because WebGPU is
   * absent (#766). The generation page shows the local-unsupported notice.
   */
  localUnsupportedNotice?: boolean;
  clarificationTriggers?: Array<{
    type: string;
    contextName?: string;
    message: string;
  }> | null;
  hardwareCapabilities?: {
    isWebGPUSupported: boolean;
    isBrowserSupported: boolean;
    isHardwareAdequate: boolean;
    estimatedVRAM: number | null;
    isRecommended: boolean;
  } | null;
}

export interface ModelSelectionFlowActions {
  transitionTo: (state: GenerateWithAiScreenState) => void;
  skipAiSetup: () => void;
  cancelModelDownload: () => void;
  setError: (message: string, errorCode?: GenerateWithAiErrorCode) => void;
  clearError: () => void;
  retryGeneration: () => void;
  restartFromSelection: () => void;
  proceedToWizard: () => void;
  regenerateManifest: () => void;
  repairModelDownload: (modelId: DomainModelId) => void;
  setClarificationNeeded: (
    triggers: Array<{
      type: string;
      contextName?: string;
      message: string;
    }>,
  ) => void;
  confirmAndContinue: () => void;
}

export function deriveStateFromEvent(
  currentState: GenerateWithAiScreenState,
  event: ModelSelectionEvent,
): GenerateWithAiScreenState {
  return transitionState(currentState, event);
}
