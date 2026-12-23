import { useState, useCallback, useEffect, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import type {
  RenderableHexagonNode,
  RenderableHexagonEdge,
  CanvasViewport,
} from "@hexagen/visualization";
import {
  RenderHexagonCanvasUseCase,
  createCanvasViewport,
} from "@hexagen/visualization";
import {
  getArchitectureGraphProvider,
  getGenerateHexagonalMapUseCase,
  getMapNodeVisualUseCase,
} from "@/lib/wire";
import type { WizardData } from "@hexagen/project-configuration";
import { useCanvasLayout } from "./useCanvasLayout";
import {
  useCanvasGraphStore,
  generateManifestHash,
} from "../stores/useCanvasGraphStore";
import { useCanvasGraphMutations } from "./useCanvasGraphMutations";
import { canvasRedrawKey } from "../canvas-redraw-key";
import { addOnName } from "../addon-overlay-presentation";
import { placeStripChips } from "../addon-overlay-nodes";
import { compileWizardGraph } from "../compile-wizard-graph";
import { TEMPLATE_MANIFESTS } from "@/generated/template-manifest.generated";

interface GraphState {
  viewport: CanvasViewport;
  selectedNodeId?: string;
}

interface UseCanvasStateResult {
  nodes: RenderableHexagonNode[];
  edges: RenderableHexagonEdge[];
  viewport: CanvasViewport;
  selectedNodeId?: string;
  onNodeDragStop: (node: RenderableHexagonNode) => void;
  onNodeDoubleClick: (node: RenderableHexagonNode) => void;
  onAddNode: () => void;
  onExportImage: () => void;
  onUpdateNode: (
    nodeId: string,
    updates: Pick<RenderableHexagonNode, "label" | "type">,
  ) => void;
  onCloseEditor: () => void;
  clearCanvasLayout: () => Promise<void>;
}

interface UseCanvasStateError {
  error: Error;
}

export function useCanvasState(
  projectId?: string,
  wizardData?: WizardData,
): UseCanvasStateResult | UseCanvasStateError {
  const [state, setState] = useState<GraphState>({
    viewport: createCanvasViewport(),
  });
  const [error, setError] = useState<Error | null>(null);

  // Ref for wizardData so callbacks that read it don't need it in their dep arrays.
  const wizardDataRef = useRef(wizardData);
  wizardDataRef.current = wizardData;

  // Redraw the canvas only when the diagram-relevant slice changes — the
  // contexts/peer mappings (compass) + the SELECTED add-on id-set (the overlay
  // keys on ids). A per-add-on answer-value change (e.g. a queue name) or a
  // governance edit leaves this stable, so the expensive compass regeneration is
  // skipped — while wizardData itself stays fresh for other consumers (the
  // answer-only optimization belongs here, not in the shared useWizardForm).
  const wizardDataHash = useMemo(
    () =>
      wizardData ? generateManifestHash(canvasRedrawKey(wizardData)) : null,
    [wizardData],
  );

  // Zustand store for structural state — useShallow prevents re-render when
  // only action function identities change (actions are stable in Zustand, but
  // the destructured object from a bare useCanvasGraphStore() call creates a
  // new reference every render).
  const { nodes, edges, manifestHash, setGraph, setManifestHash } =
    useCanvasGraphStore(
      useShallow((s) => ({
        nodes: s.nodes,
        edges: s.edges,
        manifestHash: s.manifestHash,
        setGraph: s.setGraph,
        setManifestHash: s.setManifestHash,
      })),
    );

  // Legacy persistence (will be replaced in Phase 3)
  const {
    nodePositions,
    isLoaded: layoutLoaded,
    updateNodePosition: legacyUpdatePosition,
    clearLayout,
  } = useCanvasLayout();

  /**
   * Apply saved positions from legacy persistence
   */
  const applySavedPositions = useCallback(
    (nodes: RenderableHexagonNode[]): RenderableHexagonNode[] => {
      if (!layoutLoaded || Object.keys(nodePositions).length === 0) {
        return nodes;
      }
      return nodes.map((node) => {
        const savedPosition = nodePositions[node.id];
        if (savedPosition) {
          return { ...node, position: savedPosition };
        }
        return node;
      });
    },
    [nodePositions, layoutLoaded],
  );

  /**
   * Bind the pure {@link compileWizardGraph} to this app's collaborators.
   *
   * The compile itself moved out of this hook (REA-004) — what is left here is
   * the wiring, resolved at call time from the container so the callback stays
   * referentially stable. It still reads `wizardDataRef` rather than
   * `wizardData` so it does not destabilize its dependents when the wizard's
   * object identity churns on every keystroke; the *content* change is what
   * the `loadGraph` effect keys on.
   */
  const regenerateGraphFromWizard = useCallback(
    () =>
      compileWizardGraph(wizardDataRef.current, {
        generateMap: getGenerateHexagonalMapUseCase(),
        mapNodeVisual: getMapNodeVisualUseCase(),
        templateManifestOf: (id) => TEMPLATE_MANIFESTS[id],
        addOnDisplayName: addOnName,
      }),
    [],
  );

  /**
   * Load and process graph data
   */
  const loadGraph = useCallback(async () => {
    setError(null);

    if (!layoutLoaded) {
      return;
    }

    const wd = wizardDataRef.current;
    if (wd?.boundedContexts?.length) {
      const newHash = generateManifestHash(canvasRedrawKey(wd));

      // Early exit: content unchanged — skip regeneration, store writes,
      // and viewport reset. This prevents per-keystroke cascades when
      // wizardData identity churns but the serialized form is identical.
      if (manifestHash === newHash && manifestHash !== null) {
        return;
      }

      const regenerated = regenerateGraphFromWizard();
      if (!regenerated) return;
      const { nodes: compiledNodes, edges, chips } = regenerated;

      const manifestChanged = manifestHash !== null && manifestHash !== newHash;

      let finalNodes: RenderableHexagonNode[];
      if (manifestChanged || Object.keys(nodePositions).length === 0) {
        finalNodes = compiledNodes;
      } else {
        finalNodes = applySavedPositions(compiledNodes);
      }

      // Position add-on strip chips last, from the laid-out bounding box
      // (so they always clear the lowest context). Chips use a web-only node
      // type the store + React Flow render structurally.
      const placedChips = placeStripChips(finalNodes, chips);
      if (placedChips.length > 0) {
        finalNodes = [
          ...finalNodes,
          ...(placedChips as unknown as RenderableHexagonNode[]),
        ];
      }

      setManifestHash(newHash);
      setGraph(finalNodes, edges);
      setState({
        viewport: createCanvasViewport(),
      });
      return;
    }

    if (!projectId) {
      setError(
        new Error(
          "No project ID provided. The graph must be derived from WizardData.",
        ),
      );
      return;
    }

    const provider = getArchitectureGraphProvider();
    const result = await provider.getArchitectureGraph(projectId);

    if (result.success === false) {
      setError(result.error);
      return;
    }

    const { nodes: rawNodes, edges: rawEdges } = result.data;

    const nodesWithPositions = applySavedPositions(rawNodes);

    const useCase = new RenderHexagonCanvasUseCase();
    const renderResult = await useCase.render({
      canvasId: projectId,
      nodes: nodesWithPositions,
      edges: rawEdges,
    });

    setGraph(nodesWithPositions, rawEdges);
    setState({
      viewport: renderResult.viewport,
    });
  }, [
    projectId,
    layoutLoaded,
    manifestHash,
    nodePositions,
    applySavedPositions,
    regenerateGraphFromWizard,
    setManifestHash,
    setGraph,
  ]);

  useEffect(() => {
    setError(null);
  }, [wizardData?.boundedContexts?.length]);

  useEffect(() => {
    if (layoutLoaded) {
      loadGraph();
    }
  }, [layoutLoaded, wizardDataHash, loadGraph]);

  // Graph edits (REA-004): extracted, store-subscription-free, and stable for
  // the session. This hook keeps only the selection bookkeeping that belongs to
  // its own local state.
  const {
    onNodeDragStop: mutateNodePosition,
    onAddNode: addEntityNode,
    onUpdateNode,
  } = useCanvasGraphMutations({ persistNodePosition: legacyUpdatePosition });

  const onNodeDoubleClick = useCallback((node: RenderableHexagonNode) => {
    setState((prev) => ({ ...prev, selectedNodeId: node.id }));
  }, []);

  const onAddNode = useCallback(() => {
    const newNodeId = addEntityNode();
    setState((prev) => ({ ...prev, selectedNodeId: newNodeId }));
  }, [addEntityNode]);

  const onExportImage = useCallback(() => {}, []);

  const onCloseEditor = useCallback(() => {
    setState((prev) => ({ ...prev, selectedNodeId: undefined }));
  }, []);

  /**
   * Clear persisted layout + regenerate canonical graph from wizardData. Used by
   * the Clean-up button. This drops any user-dragged positions and returns the
   * canvas to its pristine generator-produced layout.
   *
   * Falls back to setting the current store graph again when wizardData is
   * unavailable (e.g., non-wizard flows that load a projectId).
   */
  const handleClearCanvasLayout = useCallback(async () => {
    await clearLayout();

    const regenerated = regenerateGraphFromWizard();
    if (regenerated) {
      setGraph(regenerated.nodes, regenerated.edges);
      return;
    }

    const { nodes: currentNodes, edges: currentEdges } =
      useCanvasGraphStore.getState();
    setGraph(currentNodes, currentEdges);
  }, [clearLayout, regenerateGraphFromWizard, setGraph]);

  // NOTE: this `useMemo` used to sit AFTER an `if (error) return { error }`
  // early return. Going from no-error to error therefore rendered one fewer
  // hook than the previous render, which React rejects outright
  // ("Rendered fewer hooks than expected") — so the very path that reports a
  // load failure crashed the tree instead of showing it. Every hook now runs
  // before any return.
  const result = useMemo(
    () => ({
      nodes,
      edges,
      viewport: state.viewport,
      selectedNodeId: state.selectedNodeId,
      onNodeDragStop: mutateNodePosition,
      onNodeDoubleClick,
      onAddNode,
      onExportImage,
      onUpdateNode,
      onCloseEditor,
      clearCanvasLayout: handleClearCanvasLayout,
    }),
    [
      nodes,
      edges,
      state.viewport,
      state.selectedNodeId,
      mutateNodePosition,
      onNodeDoubleClick,
      onAddNode,
      onExportImage,
      onUpdateNode,
      onCloseEditor,
      handleClearCanvasLayout,
    ],
  );

  if (error) {
    return { error };
  }

  return result;
}

// Made with Bob
