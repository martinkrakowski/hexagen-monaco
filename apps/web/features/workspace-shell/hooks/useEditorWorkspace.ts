"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import type {
  PersistedEditorWorkspace,
  PersistedEditorWorkspaceFile,
} from "@hexagen/shared";
import {
  getEditorWorkspacePersistence,
  getWizardPersistence,
  getLogger,
  getMigrationReady,
} from "@/lib/wire";
import {
  UNCONFIRMED_RETRY_MS,
  isUnconfirmedOwner,
} from "../../../app/lib/unconfirmed-owner";

const DEBOUNCE_MS = 500;
// Longest a project switch waits for earlier writes before it loads anyway.
const FLUSH_WAIT_MS = 10_000;

function validateFileEntry(
  fileId: string,
  entry: unknown,
): { valid: true; file: PersistedEditorWorkspaceFile } | { valid: false } {
  if (
    entry &&
    typeof entry === "object" &&
    typeof (entry as PersistedEditorWorkspaceFile).content === "string" &&
    typeof (entry as PersistedEditorWorkspaceFile).isNew === "boolean" &&
    typeof (entry as PersistedEditorWorkspaceFile).dirty === "boolean" &&
    typeof (entry as PersistedEditorWorkspaceFile).updatedAt === "number"
  ) {
    return { valid: true, file: entry as PersistedEditorWorkspaceFile };
  }
  return { valid: false };
}

function validateWorkspace(raw: unknown): PersistedEditorWorkspace | null {
  if (!raw || typeof raw !== "object") return null;
  const w = raw as Record<string, unknown>;
  if (typeof w.schemaVersion !== "number") return null;
  if (w.schemaVersion !== 1) return null;
  if (typeof w.sessionId !== "string") return null;
  if (typeof w.updatedAt !== "number") return null;
  if (typeof w.selectedFileId !== "string" && w.selectedFileId !== null)
    return null;
  if (!w.files || typeof w.files !== "object") return null;

  const files: Record<string, PersistedEditorWorkspaceFile> = {};
  const filesObj = w.files as Record<string, unknown>;
  for (const [fileId, entry] of Object.entries(filesObj)) {
    const validated = validateFileEntry(fileId, entry);
    if (validated.valid) {
      files[fileId] = validated.file;
    }
  }

  return {
    schemaVersion: w.schemaVersion as 1,
    sessionId: w.sessionId as string,
    updatedAt: w.updatedAt as number,
    selectedFileId: w.selectedFileId as string | null,
    files,
    unpushed: typeof w.unpushed === "boolean" ? w.unpushed : false,
  };
}

export interface EditorWorkspaceState {
  selectedFileId: string | null;
  files: Map<string, PersistedEditorWorkspaceFile>;
  unpushed: boolean;
}

function stateFromLoaded(raw: unknown): EditorWorkspaceState {
  const validated = validateWorkspace(raw);
  if (validated === null) {
    return { selectedFileId: null, files: new Map(), unpushed: false };
  }
  const files = new Map<string, PersistedEditorWorkspaceFile>();
  for (const [fileId, file] of Object.entries(validated.files)) {
    files.set(fileId, file);
  }
  return {
    selectedFileId: validated.selectedFileId,
    files,
    unpushed: validated.unpushed ?? false,
  };
}

function buildWorkspace(
  sessionId: string,
  nextState: EditorWorkspaceState,
): PersistedEditorWorkspace {
  const files: Record<string, PersistedEditorWorkspaceFile> = {};
  for (const [fileId, file] of nextState.files) {
    files[fileId] = file;
  }
  return {
    schemaVersion: 1,
    sessionId,
    updatedAt: Date.now(),
    selectedFileId: nextState.selectedFileId,
    files,
    unpushed: nextState.unpushed,
  };
}

export function useEditorWorkspace() {
  const [state, setState] = useState<EditorWorkspaceState>({
    selectedFileId: null,
    files: new Map(),
    unpushed: false,
  });
  const [isLoaded, setIsLoaded] = useState(false);
  const [reloadEpoch, setReloadEpoch] = useState(0);
  const pendingWriteRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The change the armed timer will write; kept so a project switch can
  // write it at once instead of dropping it.
  const pendingSaveRef = useRef<{
    sessionId: string;
    state: EditorWorkspaceState;
  } | null>(null);
  // Writes started by a switch and not yet finished; a later load waits for
  // them so it cannot read the copy from before the write.
  const inflightFlushesRef = useRef(new Set<Promise<unknown>>());
  const [unsavedSessionId, setUnsavedSessionId] = useState<string | null>(null);
  // True from a project switch until the incoming project has loaded: the
  // emptied view must not be written under the incoming id.
  const switchingRef = useRef(false);
  const sessionIdRef = useRef<string | null>(null);
  const writesSuspendedRef = useRef(false);
  const resumeWritesAtEpochRef = useRef<number | null>(null);
  const sessionGenerationRef = useRef(0);
  // True while the stored copy could not be opened for want of a confirmed
  // sign-in: no edit is taken, and the load is tried again.
  const [unconfirmed, setUnconfirmedState] = useState(false);
  const unconfirmedRef = useRef(false);
  const [notSaving, setNotSaving] = useState(false);
  const loadSeqRef = useRef(0);
  const loadingRef = useRef(false);

  const setUnconfirmed = useCallback((value: boolean) => {
    unconfirmedRef.current = value;
    setUnconfirmedState(value);
  }, []);

  // An updater queued during a conflict reload runs when React flushes, not
  // when the update was called; resuming writes synchronously after
  // setState would let such an updater (running after the resume) arm a
  // save of the copy that LOST the conflict. Resume only in the effect that
  // runs after the commit that applied the loaded state: by then every
  // updater queued before that commit has already run while writes were
  // still suspended.
  useEffect(() => {
    if (
      resumeWritesAtEpochRef.current !== null &&
      resumeWritesAtEpochRef.current === reloadEpoch
    ) {
      resumeWritesAtEpochRef.current = null;
      writesSuspendedRef.current = false;
    }
  }, [reloadEpoch]);

  const loadWorkspace = useCallback(
    async (sessionId: string) => {
      const persistence = getEditorWorkspacePersistence();
      const seq = ++loadSeqRef.current;
      loadingRef.current = true;
      let result: Awaited<ReturnType<typeof persistence.loadWorkspace>>;
      try {
        result = await persistence.loadWorkspace(sessionId);
      } finally {
        if (seq === loadSeqRef.current) loadingRef.current = false;
      }
      // A later load, or a discard, has taken over.
      if (seq !== loadSeqRef.current) return;
      const blocked = !result.success && isUnconfirmedOwner(result.error);
      setUnconfirmed(blocked);
      if (!result.success || result.value === null) {
        setState({ selectedFileId: null, files: new Map(), unpushed: false });
        setIsLoaded(!blocked);
        return;
      }

      setState(stateFromLoaded(result.value));
      setIsLoaded(true);
    },
    [setUnconfirmed],
  );

  useEffect(() => {
    if (!unconfirmed) return;
    const retry = () => {
      const sessionId = sessionIdRef.current;
      if (!sessionId || loadingRef.current) return;
      writesSuspendedRef.current = false;
      void loadWorkspace(sessionId);
    };
    const timer = setInterval(retry, UNCONFIRMED_RETRY_MS);
    window.addEventListener("online", retry);
    window.addEventListener("focus", retry);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", retry);
      window.removeEventListener("focus", retry);
    };
  }, [unconfirmed, loadWorkspace]);

  // The last write of each project; the next write of that project starts
  // only when it has settled, so an older copy can never land after a newer one.
  const writeChainsRef = useRef(new Map<string, Promise<boolean>>());

  const saveNow = useCallback(
    async (
      sessionId: string,
      nextState: EditorWorkspaceState,
    ): Promise<boolean> => {
      const workspace = buildWorkspace(sessionId, nextState);
      const persistence = getEditorWorkspacePersistence();
      let ok = false;
      try {
        const result = await persistence.saveWorkspace(sessionId, workspace);
        ok = result.success;
        if (!result.success) {
          getLogger().warn(
            `Failed to persist workspace: ${result.error.message}`,
          );
        }
      } catch (error) {
        getLogger().warn(
          `Failed to persist workspace: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      // A failure is recorded against the project that was being saved.
      if (!ok) {
        setUnsavedSessionId(sessionId);
        setNotSaving(true);
      } else if (sessionIdRef.current === sessionId) {
        setNotSaving(false);
        setUnsavedSessionId((current) =>
          current === sessionId ? null : current,
        );
      }
      return ok;
    },
    [],
  );

  const flushToStorage = useCallback(
    (sessionId: string, nextState: EditorWorkspaceState): Promise<boolean> => {
      const chains = writeChainsRef.current;
      const previous = chains.get(sessionId);
      const run = previous
        ? previous.then(() => saveNow(sessionId, nextState))
        : saveNow(sessionId, nextState);
      chains.set(sessionId, run);
      void run.finally(() => {
        if (chains.get(sessionId) === run) chains.delete(sessionId);
      });
      return run;
    },
    [saveNow],
  );

  const trackFlush = useCallback((write: Promise<unknown>) => {
    inflightFlushesRef.current.add(write);
    void write.finally(() => inflightFlushesRef.current.delete(write));
  }, []);

  const scheduleWrite = useCallback(
    (sessionId: string, nextState: EditorWorkspaceState) => {
      if (writesSuspendedRef.current || switchingRef.current) return;
      if (pendingWriteRef.current) {
        clearTimeout(pendingWriteRef.current);
      }
      pendingSaveRef.current = { sessionId, state: nextState };
      pendingWriteRef.current = setTimeout(() => {
        pendingWriteRef.current = null;
        pendingSaveRef.current = null;
        trackFlush(flushToStorage(sessionId, nextState));
      }, DEBOUNCE_MS);
    },
    [flushToStorage, trackFlush],
  );

  const initializeFromDraft = useCallback(async () => {
    await getMigrationReady();
    const wizardPersistence = getWizardPersistence();
    const draftResult = await wizardPersistence.loadDraft();
    if (
      draftResult.success &&
      draftResult.value &&
      draftResult.value.sessionId
    ) {
      sessionIdRef.current = draftResult.value.sessionId;
      await loadWorkspace(draftResult.value.sessionId);
    } else {
      setIsLoaded(true);
    }
  }, [loadWorkspace]);

  useEffect(() => {
    initializeFromDraft();
    return () => {
      if (pendingWriteRef.current) {
        clearTimeout(pendingWriteRef.current);
      }
    };
  }, [initializeFromDraft]);

  const setSessionId = useCallback(
    async (sessionId: string) => {
      const generation = ++sessionGenerationRef.current;
      resumeWritesAtEpochRef.current = null;
      writesSuspendedRef.current = false;
      // Take the change still waiting for its timer before the state is
      // cleared; it is written below, after the screen is already empty.
      switchingRef.current = true;
      const pending = pendingSaveRef.current;
      if (pendingWriteRef.current) {
        clearTimeout(pendingWriteRef.current);
        pendingWriteRef.current = null;
      }
      pendingSaveRef.current = null;
      // Another session's files must not stay on screen, or be pushed, while
      // this one loads.
      if (sessionIdRef.current !== sessionId) {
        setState({ selectedFileId: null, files: new Map(), unpushed: false });
      }
      sessionIdRef.current = sessionId;
      setNotSaving(false);
      setUnsavedSessionId(null);
      try {
        // The change just taken for the outgoing project.
        if (pending !== null) {
          trackFlush(flushToStorage(pending.sessionId, pending.state));
        }
        // Every write in flight, including one started by an earlier switch
        // or by the debounce timer; but never for longer than the limit.
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.all([...inflightFlushesRef.current]),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve();
            }, FLUSH_WAIT_MS);
          }),
        ]);
        clearTimeout(timer);
        if (generation === sessionGenerationRef.current) {
          if (timedOut) setNotSaving(true);
        }
        // A later switch or a discard took over during the write.
        if (generation !== sessionGenerationRef.current) return;
        await loadWorkspace(sessionId);
      } finally {
        if (generation === sessionGenerationRef.current) {
          switchingRef.current = false;
        }
      }
    },
    [loadWorkspace, flushToStorage, trackFlush],
  );

  const clearSession = useCallback(async () => {
    sessionGenerationRef.current += 1;
    resumeWritesAtEpochRef.current = null;
    writesSuspendedRef.current = false;
    switchingRef.current = false;
    const sessionId = sessionIdRef.current;
    if (!sessionId) return;

    if (pendingWriteRef.current) {
      clearTimeout(pendingWriteRef.current);
      pendingWriteRef.current = null;
      pendingSaveRef.current = null;
    }
    // Item 1: null the session id before the async clear so an edit that lands
    // during the discard cannot arm the hook's own debounce (which would
    // otherwise fire saveWorkspace after the discard and rewrite the cache).
    sessionIdRef.current = null;

    loadSeqRef.current += 1;
    loadingRef.current = false;
    setUnconfirmed(false);
    setNotSaving(false);

    const persistence = getEditorWorkspacePersistence();
    await persistence.clearWorkspace(sessionId);
    // If another session took over while the clear was in flight, this late
    // discard must not cancel the new session's pending write or wipe its state.
    if (sessionIdRef.current !== null) return;
    // Item 1: cancel any pending write again right after the clear, in case a
    // timer was armed between the clear above and now, so nothing fires after
    // the discard and resurrects the discarded workspace.
    if (pendingWriteRef.current) {
      clearTimeout(pendingWriteRef.current);
      pendingWriteRef.current = null;
      pendingSaveRef.current = null;
    }
    setState({ selectedFileId: null, files: new Map(), unpushed: false });
    setIsLoaded(true);
  }, [setUnconfirmed]);

  const updateFile = useCallback(
    (fileId: string, content: string, isNew = false) => {
      if (unconfirmedRef.current) return;
      setState((prev) => {
        const existing = prev.files.get(fileId);
        const nextFiles = new Map(prev.files);
        nextFiles.set(fileId, {
          content,
          isNew: existing?.isNew ?? isNew,
          dirty: true,
          updatedAt: Date.now(),
        });
        const next = { ...prev, files: nextFiles };
        // View state updates unconditionally; persistence is best-effort.
        // Editing a previewed file must not require a persistence session.
        const sessionId = sessionIdRef.current;
        if (sessionId) scheduleWrite(sessionId, next);
        return next;
      });
    },
    [scheduleWrite],
  );

  const selectFile = useCallback(
    (fileId: string | null) => {
      if (unconfirmedRef.current) return;
      setState((prev) => {
        const next = { ...prev, selectedFileId: fileId };
        // File selection is view state — it must work whether or not a
        // persistence session exists. Persist the selection only if it does.
        const sessionId = sessionIdRef.current;
        if (sessionId) scheduleWrite(sessionId, next);
        return next;
      });
    },
    [scheduleWrite],
  );

  const markFileSaved = useCallback(
    (fileId: string) => {
      const sessionId = sessionIdRef.current;
      if (!sessionId || unconfirmedRef.current) return;

      setState((prev) => {
        const existing = prev.files.get(fileId);
        if (!existing) return prev;
        const nextFiles = new Map(prev.files);
        nextFiles.set(fileId, {
          ...existing,
          dirty: false,
          isNew: false,
          updatedAt: Date.now(),
        });
        const next = { ...prev, files: nextFiles, unpushed: true };
        scheduleWrite(sessionId, next);
        return next;
      });
    },
    [scheduleWrite],
  );

  const clearUnpushed = useCallback(() => {
    const sessionId = sessionIdRef.current;
    if (!sessionId || unconfirmedRef.current) return;
    setState((prev) => {
      const next = { ...prev, unpushed: false };
      scheduleWrite(sessionId, next);
      return next;
    });
  }, [scheduleWrite]);

  const reloadAfterConflict = useCallback(
    async (sessionId: string): Promise<boolean> => {
      if (sessionIdRef.current !== sessionId) return true;
      const generation = sessionGenerationRef.current;
      if (pendingWriteRef.current) {
        clearTimeout(pendingWriteRef.current);
        pendingWriteRef.current = null;
        pendingSaveRef.current = null;
      }
      writesSuspendedRef.current = true;
      let result: Awaited<
        ReturnType<
          ReturnType<typeof getEditorWorkspacePersistence>["loadWorkspace"]
        >
      >;
      try {
        result = await getEditorWorkspacePersistence().loadWorkspace(sessionId);
      } catch {
        if (
          sessionGenerationRef.current !== generation ||
          sessionIdRef.current !== sessionId
        ) {
          return true;
        }
        return false;
      }
      if (
        sessionGenerationRef.current !== generation ||
        sessionIdRef.current !== sessionId
      ) {
        return true;
      }
      if (!result.success) {
        // Nothing may be edited in place of a copy that could not be opened.
        if (isUnconfirmedOwner(result.error)) setUnconfirmed(true);
        return false;
      }
      if (pendingWriteRef.current) {
        clearTimeout(pendingWriteRef.current);
        pendingWriteRef.current = null;
        pendingSaveRef.current = null;
      }
      setState(stateFromLoaded(result.value));
      setIsLoaded(true);
      setReloadEpoch((e) => {
        const next = e + 1;
        resumeWritesAtEpochRef.current = next;
        return next;
      });
      return true;
    },
    [setUnconfirmed],
  );

  return {
    state,
    isLoaded,
    unconfirmed,
    notSaving,
    unsavedSessionId,
    setSessionId,
    clearSession,
    reloadAfterConflict,
    updateFile,
    selectFile,
    markFileSaved,
    clearUnpushed,
  };
}
