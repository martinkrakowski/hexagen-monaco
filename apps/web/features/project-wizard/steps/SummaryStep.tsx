"use client";

import { useEffect, useRef, useState } from "react";
import { useFormContext } from "react-hook-form";
import type {
  ProjectConfig,
  BoundedContext,
} from "@hexagen/project-configuration";

import { useZipExport } from "@/contexts/ZipExportContext";
import { useGithubPublish } from "@/contexts/GithubPublishContext";
import { useProjectExportRecord } from "@/contexts/ProjectExportRecordContext";
import type { ViewMode } from "@/types/view-mode";
import type { GenerationOutcome } from "../../workspace-shell/hooks/useProjectGenerationFlow";
import { StepHeader } from "./StepHeader";
import { WizardFooter } from "../WizardFooter";
import {
  GovernanceSummary,
  BoundedContextsSummary,
  PeerMappingsSummary,
  WorkspaceTemplateSummary,
  AddOnsSummary,
  ExportActions,
  GenerateConfirmDialog,
  SaveCopyDialog,
} from "./summary-step";

interface SummaryStepProps {
  onBack: () => void;
  onGenerate: () => Promise<GenerationOutcome>;
  canProceed: boolean;
  isGenerating: boolean;
  /** Toggles the view, so it is only called when not already on the code view. */
  onViewModeChange: (mode: ViewMode) => void;
  viewMode?: ViewMode;
  /** Why the last generation did not complete. */
  errorMessage?: string | null;
  /** Name of the saved project that generating will update. */
  openProjectName?: string;
  /** Files of that project edited in the code view. */
  editedFilePaths?: readonly string[];
  /** Set when the page holds a project that can be saved as a copy. */
  saveCopy?: {
    suggestedName: () => string;
    save: (name: string, tenantId: string | null) => Promise<string | null>;
  };
  currentStep?: number;
  totalSteps?: number;
  title?: string;
  description?: string;
}

/**
 * Final wizard step. Renders a read-only review of every prior step's
 * configuration (governance, contexts, mappings, template), export
 * actions once a project has been generated, and a confirm-to-
 * generate dialog. Sub-components live under ./summary-step/.
 */
export function SummaryStep({
  onBack,
  onGenerate,
  canProceed,
  isGenerating,
  onViewModeChange,
  viewMode,
  errorMessage,
  openProjectName,
  editedFilePaths,
  saveCopy,
  currentStep = 6,
  totalSteps = 6,
  title,
  description,
}: SummaryStepProps) {
  const { watch } = useFormContext<ProjectConfig>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  // What the copy dialog was opened with; kept while the copy takes its place.
  const [copyOffer, setCopyOffer] = useState<{
    suggestedName: string;
    sourceName?: string;
  } | null>(null);

  const { state: zipState, canExport, exportZip } = useZipExport();
  const {
    isAuthenticated,
    isPublishing,
    requestGithubExport,
    openPublishSettings,
  } = useGithubPublish();
  // The publish record is the single owner of the connected link (GOD-004), and
  // it adopts the server's link the moment a publish succeeds — so the
  // indicator no longer needs a second IDB read keyed on the export state.
  const { connectedRepo } = useProjectExportRecord();

  const isExporting = zipState.kind === "exporting" || isPublishing;

  const governance = watch("governance");
  const boundedContexts = watch("boundedContexts") || [];
  const peerMappings = watch("peerMappings") || [];
  const workspaceTemplate = watch("governance.workspaceTemplate");

  // Derived: total ports across all contexts. Shown in the confirm dialog.
  const totalPorts = boundedContexts.reduce(
    (sum: number, ctx: BoundedContext) => {
      const inCount = ctx.portConfiguration?.inboundPorts?.length || 0;
      const outCount = ctx.portConfiguration?.outboundPorts?.length || 0;
      return sum + inCount + outCount;
    },
    0,
  );

  // Read after the generation, when the props from the click are out of date.
  const viewRef = useRef({ viewMode, onViewModeChange });
  viewRef.current = { viewMode, onViewModeChange };
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleConfirm = async () => {
    setConfirmOpen(false);
    const outcome = await onGenerate();
    if (outcome.kind !== "success" || !outcome.shown) return;
    if (!mountedRef.current || viewRef.current.viewMode === "code") return;
    viewRef.current.onViewModeChange("code");
  };

  return (
    <div className="flex flex-col h-full bg-card">
      <StepHeader
        currentStep={currentStep}
        totalSteps={totalSteps}
        title={title || "Project Summary"}
        description={description || "Review your project configuration."}
      />

      <div className="flex-1 min-h-0 overflow-y-auto px-2 py-4">
        <div className="space-y-4">
          <GovernanceSummary governance={governance} />
          <BoundedContextsSummary boundedContexts={boundedContexts} />
          {peerMappings.length > 0 && (
            <PeerMappingsSummary
              peerMappings={peerMappings}
              boundedContexts={boundedContexts}
            />
          )}
          <WorkspaceTemplateSummary workspaceTemplate={workspaceTemplate} />
          <AddOnsSummary />
          {isGenerating && (
            <p role="status" className="text-sm text-muted-foreground">
              Generating the project…
            </p>
          )}
          {!isGenerating && errorMessage && (
            <p
              role="alert"
              className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {errorMessage}
            </p>
          )}
          {canExport && (
            <ExportActions
              isAuthenticated={isAuthenticated}
              isExporting={isExporting}
              onExportZip={() => void exportZip()}
              onRequestGithubExport={() => void requestGithubExport()}
              onOpenPublishSettings={() => void openPublishSettings()}
              connectedRepo={connectedRepo}
            />
          )}
        </div>
      </div>

      <WizardFooter
        onBack={onBack}
        onGenerate={() => setConfirmOpen(true)}
        canProceed={canProceed && boundedContexts.length > 0}
        isGenerating={isGenerating}
        currentStep={currentStep}
        totalSteps={totalSteps}
        showNext={false}
        onSaveCopy={
          saveCopy
            ? () =>
                setCopyOffer({
                  suggestedName: saveCopy.suggestedName(),
                  sourceName: openProjectName,
                })
            : undefined
        }
      />

      {copyOffer && saveCopy && (
        <SaveCopyDialog
          {...copyOffer}
          onSave={saveCopy.save}
          onClose={() => setCopyOffer(null)}
        />
      )}

      <GenerateConfirmDialog
        open={confirmOpen}
        boundedContextCount={boundedContexts.length}
        peerMappingCount={peerMappings.length}
        totalPorts={totalPorts}
        workspaceName={governance?.workspaceName}
        openProjectName={openProjectName}
        editedFilePaths={editedFilePaths}
        onConfirm={() => void handleConfirm()}
        onCancel={() => setConfirmOpen(false)}
      />
    </div>
  );
}
