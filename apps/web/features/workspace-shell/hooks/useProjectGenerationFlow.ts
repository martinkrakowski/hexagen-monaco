import { useCallback, useRef, useState } from "react";
import type { ProjectConfig } from "@hexagen/project-configuration";
import { wizardToManifest } from "@hexagen/wizard-orchestration";
import {
  isImportedFormState,
  parseImportedManifest,
} from "@/lib/imported-manifest";
import { getActiveTenantId } from "@/lib/active-tenant";
import type {
  GeneratedProjectContent,
  ProjectWriteFailure,
  ProjectWriteResult,
} from "@/hooks/useSavedProjects";

import { fetchWithCsrf } from "@/lib/csrf-fetch";
/** Where the generator puts the manifest in the files it returns. */
const GENERATED_MANIFEST_PATH = ".architecture/manifest.yaml";

export type SaveFailure = ProjectWriteFailure | "switched";

export type GenerationOutcome =
  | {
      kind: "success";
      projectId: string;
      manifestYaml: string;
      /** False when another project was opened while this one generated. */
      shown: boolean;
    }
  | { kind: "validation-error"; errors: string[] }
  | { kind: "network-error"; message: string }
  | { kind: "server-error"; status: number; message: string }
  | { kind: "save-error"; reason: SaveFailure; message: string }
  /** A generation is already running; this call did nothing. */
  | { kind: "busy" };

const SAVE_FAILURE_MESSAGES: Record<SaveFailure, string> = {
  "not-found":
    "This project was not found; it may have been deleted. Nothing was saved, and your work is still on this page.",
  conflict:
    "This project was changed somewhere else since you opened it, so nothing was saved. Reload the page to get the latest version, then generate again.",
  "signed-out":
    "Nothing was saved. Sign in, or check that you may change this project, then generate again.",
  "storage-full":
    "Storage is full, so nothing was saved. Free some space, then generate again.",
  switched:
    "The organisation changed while generating, so nothing was saved. Generate again.",
  failed: "The generated project could not be saved. Generate again.",
};

function saveError(reason: SaveFailure): GenerationOutcome {
  return {
    kind: "save-error",
    reason,
    message: SAVE_FAILURE_MESSAGES[reason],
  };
}

export interface UseProjectGenerationFlowReturn {
  isLoading: boolean;
  /**
   * With `openProjectId`, that project is updated; without it a new one is
   * saved.
   *
   * `savedManifestYaml` is the loaded project's stored manifest, consulted ONLY
   * when `config.manifestSource === "imported"` (import round-trip integrity,
   * Item 1.5): generation then runs off the rich manifest instead of the lossy
   * `wizardToManifest(config)` projection, and FAILS CLOSED if that manifest no
   * longer parses. For an open project the freshly read record is used instead.
   *
   * `loaded` is what the open project held when the form was filled from it,
   * and what this page has saved since. Nothing is written over anything else.
   */
  execute: (
    config: ProjectConfig,
    savedManifestYaml?: string | null,
    openProjectId?: string | null,
    loaded?: readonly GeneratedProjectContent[],
  ) => Promise<GenerationOutcome>;
}

interface UseProjectGenerationFlowOptions {
  saveProject: (
    name: string,
    formState: ProjectConfig,
    manifestYaml: string,
  ) => Promise<string | null>;
  readProjectNow: (id: string) => Promise<ProjectWriteResult>;
  updateProjectNow: (
    id: string,
    formState: ProjectConfig,
    manifestYaml: string,
    expected?: readonly GeneratedProjectContent[],
  ) => Promise<ProjectWriteResult>;
  setActiveWorkspace: (workspace: {
    projectId: string;
    name: string;
    isDirty: boolean;
    lastModifiedAt: number;
    wizardData: Record<string, unknown>;
    manifestYaml: string;
  }) => void;
  setEditorSessionId: (id: string) => void;
  /**
   * Called when a run starts; the returned function says whether the same
   * project is still open.
   */
  watchOpenProject?: () => () => boolean;
}

export function useProjectGenerationFlow(
  options: UseProjectGenerationFlowOptions,
): UseProjectGenerationFlowReturn {
  const [isLoading, setIsLoading] = useState(false);
  const runningRef = useRef(false);

  const execute = useCallback(
    async (
      config: ProjectConfig,
      savedManifestYaml?: string | null,
      openProjectId?: string | null,
      loaded?: readonly GeneratedProjectContent[],
    ): Promise<GenerationOutcome> => {
      // A ref, not `isLoading`: a second click can arrive before a re-render.
      if (runningRef.current) return { kind: "busy" };
      runningRef.current = true;
      setIsLoading(true);
      try {
        const tenantId = getActiveTenantId();
        const isStillOpen = options.watchOpenProject?.() ?? (() => true);

        let baseline: Extract<ProjectWriteResult, { ok: true }> | null = null;
        if (openProjectId) {
          const read = await options.readProjectNow(openProjectId);
          if (!read.ok) {
            return read.reason === "failed"
              ? {
                  kind: "network-error",
                  message:
                    "The saved project could not be read. Generate again.",
                }
              : saveError(read.reason);
          }
          baseline = read;
        }

        let manifest: Record<string, unknown>;
        // For an imported project the VALIDATED ORIGINAL text is what gets
        // persisted after generation — the server's emitted manifest.yaml is a
        // re-serialization that can drop comments/formatting, and overwriting
        // the stored manifest with it would erode the source of truth on every
        // generate.
        let importedYamlToPersist: string | null = null;
        if (isImportedFormState(config)) {
          // Manifest-first project: the stored manifest is the source of truth.
          // A parse/schema failure aborts (fail closed) — silently falling back
          // to the wizard projection would regenerate a degraded project and
          // recreate the exact loss this guard exists to prevent.
          const stored = baseline
            ? baseline.project.manifestYaml
            : savedManifestYaml;
          const parsed = parseImportedManifest(stored);
          if (!parsed.ok) {
            return { kind: "validation-error", errors: [parsed.message] };
          }
          manifest = parsed.manifest;
          importedYamlToPersist = stored ?? null;
        } else {
          manifest = wizardToManifest(
            config as Parameters<typeof wizardToManifest>[0],
          ) as unknown as Record<string, unknown>;
        }

        const response = await fetchWithCsrf("/api/generate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ manifest }),
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          return {
            kind: "server-error",
            status: response.status,
            message: errorData.error || "Generation failed",
          };
        }

        const result = await response.json();

        if (!result.success) {
          return {
            kind: "validation-error",
            errors: [result.error || "Unknown error"],
          };
        }

        const manifestYaml: string =
          importedYamlToPersist ??
          (result.files?.[GENERATED_MANIFEST_PATH] || "");

        // Never store a project, or replace a manifest, with nothing.
        if (!manifestYaml) {
          return {
            kind: "validation-error",
            errors: ["Generation returned no manifest."],
          };
        }

        // The stores address the organisation selected at call time.
        if (getActiveTenantId() !== tenantId) return saveError("switched");

        // Await the persistence write before setting the active workspace, so
        // the workspace never references an uncommitted project.
        let projectId: string;
        let name = config.governance?.workspaceName || "Untitled";
        if (openProjectId && baseline) {
          const updated = await options.updateProjectNow(
            openProjectId,
            config,
            manifestYaml,
            loaded ?? [baseline.project],
          );
          if (!updated.ok) return saveError(updated.reason);
          projectId = openProjectId;
          name = updated.project.name;
        } else {
          const saved = await options.saveProject(name, config, manifestYaml);
          if (!saved) {
            return {
              kind: "network-error",
              message: "Failed to save the generated project.",
            };
          }
          projectId = saved;
        }

        const shown = isStillOpen();
        if (shown) {
          options.setActiveWorkspace({
            projectId,
            name,
            isDirty: false,
            lastModifiedAt: Date.now(),
            wizardData: config as unknown as Record<string, unknown>,
            manifestYaml,
          });
        }

        return { kind: "success", projectId, manifestYaml, shown };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Network error";
        return { kind: "network-error", message };
      } finally {
        runningRef.current = false;
        setIsLoading(false);
      }
    },
    [options],
  );

  return { isLoading, execute };
}
