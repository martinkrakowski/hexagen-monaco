import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { renderHook, waitFor } from "@testing-library/react";
import type { WizardData } from "@hexagen/project-configuration";
import { HexagonalMapGeneratorAdapter } from "@hexagen/visualization";

import { useCanvasState } from "./useCanvasState";
import { compileWizardGraph } from "../compile-wizard-graph";

vi.mock("@/lib/wire", async () => {
  const visualization = await import("@hexagen/visualization");
  const projection = await import("@hexagen/ui-projection-compiler");
  const generate = new visualization.HexagonalMapGeneratorAdapter();
  const mapNodeVisual = new projection.MapNodeVisualUseCase(
    new projection.DefaultNodeVisualMapperAdapter(
      new projection.CvaVariantResolverAdapter(),
    ),
  );
  const layout = {
    loadCanvasLayout: async () => ({ success: true, value: null }),
    saveCanvasLayout: async () => ({ success: true }),
    clearCanvasLayout: async () => ({ success: true }),
  };
  return {
    getGenerateHexagonalMapUseCase: () => generate,
    getMapNodeVisualUseCase: () => mapNodeVisual,
    getArchitectureGraphProvider: () => undefined,
    getCanvasLayoutPersistence: () => layout,
    getWizardPersistence: () => ({
      loadDraft: async () => ({ success: true, value: null }),
    }),
    getLogger: () => ({ warn: () => {}, error: () => {} }),
  };
});

const wizard = {
  boundedContexts: ["Orders", "Billing", "Catalog", "Shipping", "Identity"].map(
    (name) => ({
      id: `ctx-${name.toLowerCase()}`,
      name,
      coreDomainEntities: [`${name}Entity`],
      valueObjects: [],
      domainEvents: [],
      useCases: [`Create${name}`],
      portConfiguration: { inboundPorts: [], outboundPorts: [] },
    }),
  ),
  externalContexts: [],
  peerMappings: [],
  addOnsAnswers: {},
} as unknown as WizardData;

describe("useCanvasState", () => {
  it("shows every node at the position the map generator gave it", async () => {
    const { getMapNodeVisualUseCase } = await import("@/lib/wire");
    const graph = compileWizardGraph(wizard, {
      generateMap: new HexagonalMapGeneratorAdapter(),
      mapNodeVisual: getMapNodeVisualUseCase(),
      templateManifestOf: () => undefined,
      addOnDisplayName: (id) => id,
    });
    assert.ok(graph);

    const { result } = renderHook(() => useCanvasState(undefined, wizard));

    await waitFor(() => {
      assert.ok(!("error" in result.current));
      assert.equal(result.current.nodes.length, graph.nodes.length);
    });
    assert.ok(!("error" in result.current));
    assert.deepEqual(
      result.current.nodes.map((n) => [n.id, n.position]),
      graph.nodes.map((n) => [n.id, n.position]),
    );
    assert.ok(graph.nodes.some((n) => n.parentId));
  });
});
