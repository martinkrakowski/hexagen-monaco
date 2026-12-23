"use client";

import { useEffect, useMemo } from "react";

import { useEditorWorkspace } from "./useEditorWorkspace";
import {
  useActiveWorkspace,
  type ActiveWorkspace,
} from "@/contexts/ActiveWorkspaceContext";

export interface UseEditorSessionReturn {
  // Editor workspace state
  selectedFileId: string | null;
  editedFiles: Record<string, string>;
  /** True when edits have been saved locally but not yet pushed to GitHub. */
  unpushed: boolean;
  /** The stored copy is not open yet: nothing may be edited. */
  unconfirmed: boolean;
  /** The last save was refused. */
  notSaving: boolean;

  // Editor actions
  setSessionId: (id: string) => void;
  clearSession: () => void;
  /** Reloads the workspace from storage after a conflict choice; no save is scheduled until the load answers. */
  reloadAfterConflict: (id: string) => Promise<boolean>;
  selectFile: (id: string | null) => void;
  updateFile: (id: string, content: string, isNew?: boolean) => void;
  markFileSaved: (id: string) => void;
  /** Clears the `unpushed` flag after a successful push. */
  clearUnpushed: () => void;

  // Active workspace
  activeWorkspace: ActiveWorkspace | null;
  setActiveWorkspace: (workspace: ActiveWorkspace) => void;
  clearActiveWorkspace: () => void;
}

/**
 * Unifies the editor workspace (per-session file state) and active
 * workspace (current project metadata + manifest). The two hooks are
 * composed here because every project-lifecycle operation needs both:
 * loading a project sets a new session id AND writes active workspace,
 * clearing a project drops the session AND clears active workspace.
 */
export function useEditorSession(): UseEditorSessionReturn {
  const {
    state,
    unconfirmed,
    notSaving,
    setSessionId,
    clearSession,
    reloadAfterConflict,
    selectFile,
    updateFile,
    markFileSaved,
    clearUnpushed,
  } = useEditorWorkspace();

  const { activeWorkspace, setActiveWorkspace, clearActiveWorkspace } =
    useActiveWorkspace();

  // Key the editor's persistence session on the active project's stable id.
  // The project id comes from `?project=` in the URL and is re-applied (via
  // setActiveWorkspace) on every load — including reloads and after generation
  // — so editor edits and the open file persist and restore. Previously the
  // session was a random per-load id (or unset), so nothing survived a reload.
  useEffect(() => {
    if (activeWorkspace?.projectId) {
      void setSessionId(activeWorkspace.projectId);
    }
  }, [activeWorkspace?.projectId, setSessionId]);

  // Memo: flattens the Map<fileId, FileEntry> into Record<fileId, content>
  // for consumers that only need file text (Monaco viewer, diff panels).
  const editedFiles = useMemo(() => {
    const record: Record<string, string> = {};
    for (const [fileId, entry] of state.files) {
      record[fileId] = entry.content;
    }
    return record;
  }, [state.files]);

  return useMemo(
    () => ({
      selectedFileId: state.selectedFileId,
      editedFiles,
      unpushed: state.unpushed,
      unconfirmed,
      notSaving,
      setSessionId,
      clearSession,
      reloadAfterConflict,
      selectFile,
      updateFile,
      markFileSaved,
      clearUnpushed,
      activeWorkspace,
      setActiveWorkspace,
      clearActiveWorkspace,
    }),
    [
      state.selectedFileId,
      editedFiles,
      state.unpushed,
      unconfirmed,
      notSaving,
      setSessionId,
      clearSession,
      reloadAfterConflict,
      selectFile,
      updateFile,
      markFileSaved,
      clearUnpushed,
      activeWorkspace,
      setActiveWorkspace,
      clearActiveWorkspace,
    ],
  );
}
