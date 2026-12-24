"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { SavedProject } from "@hexagen/shared";
import {
  decideArchitectureChange,
  proposeArchitectureChange,
  type ArchitectureChangeCode,
  type ArchitectureProposal,
  type ChangeTarget,
} from "../../app/lib/adapters/http-architecture-changes.adapter";
import {
  getCapabilities,
  onCapabilityCacheInvalidated,
} from "../../app/lib/manifest-generation/capability-cache";

/** The longest text one request may carry. */
export const INTENT_LIMIT = 2_000;

/** How long the server offers undo after an accept. */
const UNDO_LIFETIME_MS = 24 * 60 * 60 * 1000;

const UNDO_KEY = "hexagen:architecture-undo";

/**
 * A question has no thread on the server: the first text and the answer are
 * sent as one new request. The answer is kept whole where it fits.
 */
export function composeAnswerIntent(first: string, answer: string): string {
  const reply = answer.trim().slice(0, INTENT_LIMIT);
  const room = Math.max(0, INTENT_LIMIT - reply.length - 1);
  return room === 0 ? reply : `${first.slice(0, room)}\n${reply}`;
}

/** True only when the server says the feature is on. */
export function useArchitectureChangesAvailable(): boolean {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let live = true;
    const read = () => {
      getCapabilities().then(
        (result) => {
          if (live) setAvailable(result.architectureChanges === true);
        },
        () => {
          if (live) setAvailable(false);
        },
      );
    };
    read();
    const unsubscribe = onCapabilityCacheInvalidated(read);
    return () => {
      live = false;
      unsubscribe();
    };
  }, []);
  return available;
}

/** The project after an accept or an undo, as the server answered it. */
export interface AppliedProject {
  project: SavedProject;
  /** Null when not known: read the project again before writing to it. */
  rev: string | null;
  /**
   * False when the user has left this project: update its saved record only,
   * never the form or the canvas.
   */
  onScreen: boolean;
  /**
   * True when the project was edited here while the request was on its way.
   * The form and the canvas must then keep what they hold.
   */
  edited: boolean;
}

/**
 * The page's writes, held back while the server changes the project. Exactly
 * one of the two is called.
 */
export interface ProjectWriteHold {
  /** Show and save the returned project, then start saving again. */
  apply(result: AppliedProject): void | Promise<void>;
  /**
   * Start saving again, any edit made here meanwhile included. `uncertain` means the server
   * may have changed the project: read it again before writing.
   */
  release(state: { uncertain: boolean }): void;
}

/** What the page tells the hook about the project in front of the user. */
export interface ArchitectureChangeProject {
  projectId: string | null;
  tenantId: string | null;
  /** False for a project that exists in this browser only. */
  onServer: boolean;
  canWrite: boolean;
  /** Finish the pending saves. False when the project could not be saved. */
  flush(): Promise<boolean>;
  /** Drop the pending save and stop saving. Null when that was not possible. */
  hold(): Promise<ProjectWriteHold | null>;
}

/** One project's key, in the slot, the edit counts and the undo storage. */
function projectKeyOf(
  tenantId: string | null,
  projectId: string | null,
): string {
  return JSON.stringify([tenantId, projectId]);
}

export type ArchitectureChangeState =
  | { status: "idle" }
  | { status: "working" }
  | { status: "question"; question: string }
  | {
      status: "proposal" | "accepting";
      proposal: ArchitectureProposal;
      /** The project was edited here since the request: ask again. */
      stale: boolean;
      expired: boolean;
      rejecting: boolean;
      /** Why the last decision did nothing; the proposal is still open. */
      problem: ArchitectureChangeCode | null;
    }
  | { status: "accepted" }
  | {
      status: "failed";
      code: ArchitectureChangeCode | "not_saved" | "save_failed";
      during: "ask" | "accept" | "reject";
    };

/** The change that may still be undone in this tab. */
export interface LastAcceptedChange {
  changeId: string;
  undoUntil: number;
  undoing: boolean;
  /** False once the server has said that undo is no longer possible. */
  canUndo: boolean;
  problem: ArchitectureChangeCode | "save_failed" | null;
}

/** The server did nothing, and the same proposal may be decided again. */
const RETRYABLE: readonly ArchitectureChangeCode[] = [
  "rate_limited",
  "signed_out",
];
/** The request may have reached the project all the same. */
const UNCERTAIN: readonly ArchitectureChangeCode[] = [
  "network",
  "persistence",
  "unknown",
];
const UNDO_IS_OVER: readonly ArchitectureChangeCode[] = [
  "project_changed",
  "change_closed",
  "not_available",
];

type UndoEntries = Record<string, { changeId: string; undoUntil: number }>;

function readUndoEntries(): UndoEntries {
  try {
    const value: unknown = JSON.parse(
      window.sessionStorage.getItem(UNDO_KEY) ?? "{}",
    );
    return value !== null && typeof value === "object"
      ? (value as UndoEntries)
      : {};
  } catch {
    return {};
  }
}

/** Only the id and the time limit are stored, never anything of the project. */
function rememberUndo(
  projectKey: string,
  entry: UndoEntries[string] | null,
): void {
  const entries = readUndoEntries();
  if (entry) entries[projectKey] = entry;
  else delete entries[projectKey];
  try {
    window.sessionStorage.setItem(UNDO_KEY, JSON.stringify(entries));
  } catch {
    // Without storage, undo is offered until the page is left.
  }
}

function recallUndo(projectKey: string): LastAcceptedChange | null {
  const entry = readUndoEntries()[projectKey];
  if (
    !entry ||
    typeof entry.changeId !== "string" ||
    !(entry.undoUntil > Date.now())
  ) {
    return null;
  }
  return { ...entry, undoing: false, canUndo: true, problem: null };
}

/** The server has made the change, whatever the page then does with it. */
async function show(writes: ProjectWriteHold, result: AppliedProject) {
  try {
    await writes.apply(result);
  } catch (error) {
    console.error("[architecture-change] showing the project failed", error);
  }
}

const IDLE: ArchitectureChangeState = { status: "idle" };

interface Slot {
  key: string;
  state: ArchitectureChangeState;
  last: LastAcceptedChange | null;
  /** The project's edit count when the open proposal was asked for. */
  askedAtEdit: number;
}

export function useArchitectureChange(project: ArchitectureChangeProject) {
  const available = useArchitectureChangesAvailable();
  const { projectId, tenantId } = project;
  const key = projectKeyOf(tenantId, projectId);

  // The ref is what the actions read, so two clicks in one tick see the first.
  const slotRef = useRef<Slot>({
    key,
    state: IDLE,
    last: null,
    askedAtEdit: 0,
  });
  const [slot, setSlot] = useState<Slot>(slotRef.current);
  const commit = useCallback((next: Partial<Slot>) => {
    slotRef.current = { ...slotRef.current, ...next };
    setSlot(slotRef.current);
  }, []);

  const projectRef = useRef(project);
  const mountedRef = useRef(true);
  /** Changes with every request and every switch; late events are dropped. */
  const tokenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  /** Projects with a decision on its way. */
  const decidingRef = useRef(new Set<string>());
  /** Local edits seen, counted for each project. */
  const editsRef = useRef(new Map<string, number>());
  const editsOf = useCallback(
    (projectKey: string) => editsRef.current.get(projectKey) ?? 0,
    [],
  );
  /** The text behind an open question, kept only while it is open. */
  const firstIntentRef = useRef("");

  useLayoutEffect(() => {
    projectRef.current = project;
  });

  const stopAsking = useCallback(() => {
    tokenRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    firstIntentRef.current = "";
  }, []);

  useLayoutEffect(() => {
    mountedRef.current = true;
    commit({ key, state: IDLE, last: recallUndo(key) });
    return () => {
      mountedRef.current = false;
      stopAsking();
    };
  }, [key, commit, stopAsking]);

  /**
   * Call in the same handler as every local edit of a project, before or after
   * a switch to another one, naming the project that was edited. Saving,
   * loading and showing an applied project are not edits.
   */
  const noteEdit = useCallback(
    (target: ChangeTarget): void => {
      const projectKey = projectKeyOf(target.tenantId, target.projectId);
      editsRef.current.set(projectKey, editsOf(projectKey) + 1);
      const { state, key: shownKey } = slotRef.current;
      if (
        shownKey === projectKey &&
        state.status === "proposal" &&
        !state.stale
      ) {
        commit({ state: { ...state, stale: true } });
      }
    },
    [commit, editsOf],
  );

  const expiresAt =
    slot.state.status === "proposal" && !slot.state.expired
      ? slot.state.proposal.expiresAt
      : null;
  useEffect(() => {
    if (expiresAt === null) return;
    const timer = setTimeout(
      () => {
        const { state } = slotRef.current;
        if (state.status === "proposal") {
          commit({ state: { ...state, expired: true } });
        }
      },
      Math.max(0, expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [expiresAt, commit]);

  /** Whether the user is still on the project with this key. */
  const isCurrent = useCallback(
    (projectKey: string) =>
      mountedRef.current && slotRef.current.key === projectKey,
    [],
  );

  const ask = useCallback(
    async (text: string): Promise<void> => {
      const intent = text.trim().slice(0, INTENT_LIMIT);
      const { projectId, tenantId, canWrite, onServer, flush } =
        projectRef.current;
      const { state, key: projectKey } = slotRef.current;
      if (!available || !projectId || !intent) return;
      if (state.status === "working" || state.status === "accepting") return;
      if (decidingRef.current.has(projectKey)) return;
      const refuse = (code: ArchitectureChangeCode | "not_saved") =>
        commit({ state: { status: "failed", code, during: "ask" } });
      if (!canWrite) return refuse("forbidden");
      if (!onServer) return refuse("not_saved");

      stopAsking();
      const token = tokenRef.current;
      const abort = new AbortController();
      abortRef.current = abort;
      commit({ state: { status: "working" } });
      // Taken before saving, so an edit made during the save counts.
      const askedAt = editsOf(projectKey);

      const saved = await flush().catch(() => false);
      if (token !== tokenRef.current) return;
      if (!saved) {
        commit({
          state: { status: "failed", code: "save_failed", during: "ask" },
        });
        return;
      }

      const outcome = await proposeArchitectureChange(
        { projectId, tenantId },
        intent,
        abort.signal,
      );
      if (token !== tokenRef.current) return;
      abortRef.current = null;
      if (outcome.kind === "failed") return refuse(outcome.code);
      if (outcome.kind === "question") {
        firstIntentRef.current = intent;
        commit({
          state: { status: "question", question: outcome.question },
        });
        return;
      }
      commit({
        askedAtEdit: askedAt,
        state: {
          status: "proposal",
          proposal: outcome.proposal,
          stale: editsOf(projectKey) !== askedAt,
          expired: outcome.proposal.expiresAt <= Date.now(),
          rejecting: false,
          problem: null,
        },
      });
    },
    [available, commit, stopAsking, editsOf],
  );

  const answer = useCallback(
    async (text: string): Promise<void> => {
      if (slotRef.current.state.status !== "question" || !text.trim()) return;
      await ask(composeAnswerIntent(firstIntentRef.current, text));
    },
    [ask],
  );

  /** Leave the current request, question, proposal or failure. */
  const dismiss = useCallback(() => {
    const { state, key: projectKey } = slotRef.current;
    if (state.status === "accepting" || decidingRef.current.has(projectKey)) {
      return;
    }
    stopAsking();
    commit({ state: IDLE });
  }, [commit, stopAsking]);

  const accept = useCallback(
    async (options: { confirmedRemovals?: boolean } = {}): Promise<void> => {
      const { state, key: projectKey, askedAtEdit } = slotRef.current;
      const { projectId, tenantId, hold } = projectRef.current;
      if (!available || !projectId || state.status !== "proposal") return;
      if (decidingRef.current.has(projectKey)) return;
      const { proposal } = state;
      if (state.stale || proposal.expiresAt <= Date.now()) return;
      if (proposal.removesManyContexts && !options.confirmedRemovals) return;
      const target: ChangeTarget = { projectId, tenantId };

      decidingRef.current.add(projectKey);
      try {
        commit({
          state: { ...state, status: "accepting", problem: null },
        });
        const writes = await hold().catch(() => null);
        const edited = editsOf(projectKey) !== askedAtEdit;
        if (!isCurrent(projectKey) || !writes || edited) {
          writes?.release({ uncertain: false });
          if (!isCurrent(projectKey)) return;
          commit({
            state: writes
              ? { ...state, stale: true }
              : { status: "failed", code: "save_failed", during: "accept" },
          });
          return;
        }

        const outcome = await decideArchitectureChange(
          target,
          proposal.changeId,
          "accept",
        );
        if (outcome.kind === "failed" || !outcome.project) {
          const code = outcome.kind === "failed" ? outcome.code : "unknown";
          writes.release({ uncertain: UNCERTAIN.includes(code) });
          if (!isCurrent(projectKey)) return;
          // Another project may have asked meanwhile: put the count back too.
          commit({
            askedAtEdit,
            state: RETRYABLE.includes(code)
              ? {
                  ...state,
                  stale: editsOf(projectKey) !== askedAtEdit,
                  problem: code,
                }
              : { status: "failed", code, during: "accept" },
          });
          return;
        }

        const entry = {
          changeId: proposal.changeId,
          undoUntil: Date.now() + UNDO_LIFETIME_MS,
        };
        rememberUndo(projectKey, entry);
        await show(writes, {
          project: outcome.project,
          rev: outcome.rev,
          onScreen: isCurrent(projectKey),
          edited: editsOf(projectKey) !== askedAtEdit,
        });
        if (!isCurrent(projectKey)) return;
        commit({
          state: { status: "accepted" },
          last: { ...entry, undoing: false, canUndo: true, problem: null },
        });
      } finally {
        decidingRef.current.delete(projectKey);
      }
    },
    [available, commit, isCurrent, editsOf],
  );

  const reject = useCallback(async (): Promise<void> => {
    const { state, key: projectKey, askedAtEdit } = slotRef.current;
    const { projectId, tenantId } = projectRef.current;
    if (!available || !projectId || state.status !== "proposal") return;
    if (decidingRef.current.has(projectKey)) return;

    decidingRef.current.add(projectKey);
    try {
      commit({ state: { ...state, rejecting: true, problem: null } });
      const outcome = await decideArchitectureChange(
        { projectId, tenantId },
        state.proposal.changeId,
        "reject",
      );
      if (!isCurrent(projectKey)) return;
      // A proposal that is already closed needs no rejection.
      if (outcome.kind === "done" || outcome.code === "change_closed") {
        commit({ state: IDLE });
        return;
      }
      commit({
        askedAtEdit,
        state: RETRYABLE.includes(outcome.code)
          ? {
              ...state,
              stale: state.stale || editsOf(projectKey) !== askedAtEdit,
              rejecting: false,
              problem: outcome.code,
            }
          : { status: "failed", code: outcome.code, during: "reject" },
      });
    } finally {
      decidingRef.current.delete(projectKey);
    }
  }, [available, commit, isCurrent, editsOf]);

  const undo = useCallback(async (): Promise<void> => {
    const { state, last, key: projectKey } = slotRef.current;
    const { projectId, tenantId, flush, hold } = projectRef.current;
    if (!available || !projectId || !last?.canUndo) return;
    if (state.status === "working" || decidingRef.current.has(projectKey)) {
      return;
    }
    const over = (problem: ArchitectureChangeCode) => {
      rememberUndo(projectKey, null);
      if (isCurrent(projectKey)) {
        commit({ last: { ...last, canUndo: false, problem } });
      }
    };
    if (last.undoUntil <= Date.now()) return over("change_closed");

    decidingRef.current.add(projectKey);
    try {
      commit({ last: { ...last, undoing: true, problem: null } });
      const startedAt = editsOf(projectKey);
      // Holding drops the pending save, so the edits are saved first. The
      // server then refuses an undo that would write over them.
      const saved = await flush().catch(() => false);
      if (!isCurrent(projectKey)) return;
      if (!saved) {
        commit({ last: { ...last, problem: "save_failed" } });
        return;
      }
      const writes = await hold().catch(() => null);
      if (!writes || !isCurrent(projectKey)) {
        writes?.release({ uncertain: false });
        if (isCurrent(projectKey)) {
          commit({ last: { ...last, problem: "save_failed" } });
        }
        return;
      }
      if (editsOf(projectKey) !== startedAt) {
        writes.release({ uncertain: false });
        return over("project_changed");
      }
      const outcome = await decideArchitectureChange(
        { projectId, tenantId },
        last.changeId,
        "undo",
      );
      if (outcome.kind === "failed" || !outcome.project) {
        const code = outcome.kind === "failed" ? outcome.code : "unknown";
        writes.release({ uncertain: UNCERTAIN.includes(code) });
        if (UNDO_IS_OVER.includes(code)) return over(code);
        if (isCurrent(projectKey)) {
          commit({ last: { ...last, problem: code } });
        }
        return;
      }
      rememberUndo(projectKey, null);
      await show(writes, {
        project: outcome.project,
        rev: outcome.rev,
        onScreen: isCurrent(projectKey),
        edited: editsOf(projectKey) !== startedAt,
      });
      if (!isCurrent(projectKey)) return;
      // An open proposal was made for the version that is now gone.
      stopAsking();
      commit({ state: IDLE, last: null });
    } finally {
      decidingRef.current.delete(projectKey);
    }
  }, [available, commit, isCurrent, stopAsking, editsOf]);

  // Nothing of another project is shown, not even for one render.
  const shown = slot.key === key;
  return {
    available,
    state: shown ? slot.state : IDLE,
    lastAccepted: shown ? slot.last : null,
    ask,
    answer,
    accept,
    reject,
    undo,
    dismiss,
    noteEdit,
  };
}
