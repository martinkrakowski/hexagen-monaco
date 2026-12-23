import { describe, it, vi } from "vitest";
import assert from "node:assert";
import {
  GenerateWithAiFlowUseCase,
  type GenerateWithAiFlowCallbacks,
} from "../../../src/application/use-cases/generate-with-ai-flow.use-case";
import type {
  ClientManifestGenerationAdaptersPhaseResult,
  ClientManifestGenerationPort,
  ClientManifestGenerationResult,
} from "../../../src/application/ports/in/client-manifest-generation.port";
import type { ClarificationTrigger } from "@hexagen/agentic-interaction";

type FlowUseCase = ClientManifestGenerationPort;

function createMockUseCase(
  overrides: Partial<{
    generateTopologyResult: ClientManifestGenerationResult;
    extractAdaptersResult: ClientManifestGenerationAdaptersPhaseResult;
    renderManifestResult: Awaited<ReturnType<FlowUseCase["renderManifest"]>>;
    checkClarificationTriggersResult: ClarificationTrigger[];
  }>,
): ClientManifestGenerationPort {
  return {
    generateTopology: vi.fn<FlowUseCase["generateTopology"]>(
      async () =>
        overrides.generateTopologyResult ?? {
          ok: true,
          topology: {
            workspace: { name: "test", description: "test" },
            boundedContexts: [],
          },
          warnings: [],
        },
    ),
    extractAdapters: vi.fn<FlowUseCase["extractAdapters"]>(
      async () =>
        overrides.extractAdaptersResult ?? {
          ok: true,
          draft: {
            workspace: { name: "test", description: "test" },
            boundedContexts: [],
          },
          diagnostics: [],
        },
    ),
    renderManifest: vi.fn<FlowUseCase["renderManifest"]>(
      async () =>
        overrides.renderManifestResult ?? {
          yaml: "test: yaml",
          diagnostics: [],
        },
    ),
    checkClarificationTriggers: vi.fn<
      FlowUseCase["checkClarificationTriggers"]
    >(() => overrides.checkClarificationTriggersResult ?? []),
  };
}

describe("GenerateWithAiFlowUseCase", () => {
  it("returns complete with manifest on successful generation", async () => {
    const mockUseCase = createMockUseCase({});
    const useCase = new GenerateWithAiFlowUseCase(mockUseCase);

    const callbacks: GenerateWithAiFlowCallbacks = {
      onError: () => {},
      onSaveGenerationResult: () => {},
      onClarificationNeeded: () => {},
      onStepDetail: () => {},
    };

    const result = await useCase.execute(
      { description: "test project" },
      new AbortController().signal,
      callbacks,
    );

    assert.strictEqual(result.kind, "complete");
    assert.strictEqual(
      (result as { kind: "complete"; manifest: string }).manifest,
      "test: yaml",
    );
  });

  it("returns clarification_needed when triggers exist", async () => {
    const mockUseCase = createMockUseCase({
      checkClarificationTriggersResult: [
        {
          type: "no-inbound-ports",
          contextName: "TestCtx",
          message: "Port missing",
        },
      ],
    });
    const useCase = new GenerateWithAiFlowUseCase(mockUseCase);

    const callbacks: GenerateWithAiFlowCallbacks = {
      onError: () => {},
      onSaveGenerationResult: () => {},
      onClarificationNeeded: () => {},
      onStepDetail: () => {},
    };

    const result = await useCase.execute(
      { description: "test project" },
      new AbortController().signal,
      callbacks,
    );

    assert.strictEqual(result.kind, "clarification_needed");
  });

  it("returns error on topology generation failure", async () => {
    const mockUseCase = createMockUseCase({
      generateTopologyResult: {
        ok: false,
        error:
          "Generated manifest has invalid YAML: mapping values are not allowed here",
      },
    });
    const useCase = new GenerateWithAiFlowUseCase(mockUseCase);

    const callbacks: GenerateWithAiFlowCallbacks = {
      onError: () => {},
      onSaveGenerationResult: () => {},
      onClarificationNeeded: () => {},
      onStepDetail: () => {},
    };

    const result = await useCase.execute(
      { description: "test project" },
      new AbortController().signal,
      callbacks,
    );

    assert.strictEqual(result.kind, "error");
    assert.strictEqual(
      (result as { kind: "error"; code: string }).code,
      "yaml_validation_failed",
    );
  });

  it("calls onStepDetail throughout execution", async () => {
    const mockUseCase = createMockUseCase({});
    const useCase = new GenerateWithAiFlowUseCase(mockUseCase);

    const steps: string[] = [];
    const callbacks: GenerateWithAiFlowCallbacks = {
      onError: () => {},
      onSaveGenerationResult: () => {},
      onClarificationNeeded: () => {},
      onStepDetail: (detail) => steps.push(detail),
    };

    await useCase.execute(
      { description: "test project" },
      new AbortController().signal,
      callbacks,
    );

    assert.ok(steps.length >= 3);
    assert.ok(steps.some((s) => s.includes("Analyzing")));
    assert.ok(steps.some((s) => s.includes("Extracting")));
    assert.ok(steps.some((s) => s.includes("Rendering")));
  });
});
