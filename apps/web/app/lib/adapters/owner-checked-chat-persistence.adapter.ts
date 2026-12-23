import { del, get, keys, set } from "idb-keyval";
import type {
  ChatMessage,
  ChatPersistencePort,
  GovernanceEntry,
} from "@hexagen/local-llm";
import type { Result } from "@hexagen/shared";
import { UNCONFIRMED_OWNER_MESSAGE } from "../unconfirmed-owner";
import {
  REMOTE_REQUEST_TIMEOUT_MS,
  defaultUserIdSource,
  resetCachedUserId,
} from "./http-owner-document.adapter";

const THREAD_OWNER_PREFIX = "hexagen:governance-owner:";
/** The browser adapter's key prefix for a stored thread. */
const STORED_THREAD_PREFIX = "hexagen:governance:";
/** Mirrors the editor workspace adapter's key prefix for a cached workspace. */
const WORKSPACE_KEY_PREFIX = "hexagen:workspace:";
/** Mirrors the editor workspace adapter's per-project lift stamp map key. */
const LIFT_STAMP_KEY = "hexagen:workspace-lift";
/** Recorded for a thread written with nobody signed in. */
const NO_OWNER = "";

const failure = (
  message = "this thread belongs to another sign-in",
): { success: false; error: Error } => ({
  success: false,
  error: new Error(message),
});

/**
 * Checks the owner of a governance thread before the browser copy is read or
 * replaced. A thread from before owners were recorded counts as the first owner
 * of the saved-projects cache. Chat history passes through; a project purge leaves other users' threads.
 * A thread whose load was withheld takes no save until a load shows it.
 */
export class OwnerCheckedChatPersistence implements ChatPersistencePort {
  /** The last user id the session gave this tab; used for writes only. */
  private lastUserId: string | null = null;
  private readonly withheld = new Set<string>();
  /** Threads this tab has been shown; a later failed check leaves them usable. */
  private readonly opened = new Set<string>();

  constructor(
    private readonly inner: ChatPersistencePort,
    private readonly fallbackOwner: () => Promise<string | null>,
    private readonly userIdSource: () => Promise<
      string | null
    > = defaultUserIdSource,
  ) {}

  loadChatHistory(): Promise<Result<ChatMessage[]>> {
    return this.inner.loadChatHistory();
  }

  saveChatHistory(messages: ChatMessage[]): Promise<Result<void>> {
    return this.inner.saveChatHistory(messages);
  }

  clearChatHistory(): Promise<Result<void>> {
    return this.inner.clearChatHistory();
  }

  async purgeProjectData(projectId: string): Promise<Result<void>> {
    try {
      const userId = await this.confirmedUser();
      const kept = await this.threadsOfOthers(projectId, userId);
      const keptWorkspace = await this.workspaceOfOther(projectId, userId);
      const purged = await this.inner.purgeProjectData(projectId);
      for (const [contextKey, entries] of kept) {
        const back = await this.inner.saveGovernanceThread(contextKey, entries);
        if (!back.success) return back;
      }
      if (keptWorkspace !== undefined) {
        await set(WORKSPACE_KEY_PREFIX + projectId, keptWorkspace.value);
      }
      return purged;
    } catch (cause) {
      return { success: false, error: cause };
    }
  }

  async loadGovernanceThread(
    contextKey: string,
  ): Promise<Result<GovernanceEntry[]>> {
    try {
      const userId = await this.currentUser();
      if (await this.isOpenTo(contextKey, userId)) {
        this.withheld.delete(contextKey);
        this.opened.add(contextKey);
      } else {
        const stored = await this.inner.loadGovernanceThread(contextKey);
        if (stored.success && stored.value.length === 0) return stored;
        if (userId !== null || !this.opened.has(contextKey)) {
          this.withheld.add(contextKey);
        }
        // Unconfirmed is not empty: the caller may be the owner.
        return userId === null
          ? failure(UNCONFIRMED_OWNER_MESSAGE)
          : { success: true, value: [] };
      }
    } catch (cause) {
      return { success: false, error: cause };
    }
    return this.inner.loadGovernanceThread(contextKey);
  }

  /**
   * The stored thread as a save of this tab may change it: refused when a save
   * would be, so a session that ended does not stop the writer.
   */
  async loadForSave(contextKey: string): Promise<Result<GovernanceEntry[]>> {
    try {
      if (await this.refusesSave(contextKey, await this.writer())) {
        return failure();
      }
    } catch (cause) {
      return { success: false, error: cause };
    }
    return this.inner.loadGovernanceThread(contextKey);
  }

  async saveGovernanceThread(
    contextKey: string,
    entries: GovernanceEntry[],
  ): Promise<Result<void>> {
    try {
      const writer = await this.writer();
      if (await this.refusesSave(contextKey, writer)) return failure();
      // Recorded before the entries, so that they are never there without it.
      await set(THREAD_OWNER_PREFIX + contextKey, writer ?? NO_OWNER);
    } catch (cause) {
      return { success: false, error: cause };
    }
    return this.inner.saveGovernanceThread(contextKey, entries);
  }

  async clearGovernanceThread(contextKey: string): Promise<Result<void>> {
    try {
      const writer = await this.writer();
      if (await this.holdsOthersThread(contextKey, writer)) return failure();
      const cleared = await this.inner.clearGovernanceThread(contextKey);
      if (cleared.success) await del(THREAD_OWNER_PREFIX + contextKey);
      return cleared;
    } catch (cause) {
      return { success: false, error: cause };
    }
  }

  private async writer(): Promise<string | null> {
    return (await this.currentUser()) ?? this.lastUserId;
  }

  private async refusesSave(
    contextKey: string,
    writer: string | null,
  ): Promise<boolean> {
    return (
      this.withheld.has(contextKey) ||
      (await this.holdsOthersThread(contextKey, writer))
    );
  }

  /**
   * Asks the session again before something is removed: the remembered id is
   * out of date once another tab has signed in someone else. Null when the
   * session does not say in time.
   */
  private async confirmedUser(): Promise<string | null> {
    resetCachedUserId();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), REMOTE_REQUEST_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.currentUser(), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The project's stored threads that are not this user's to remove, with or
   * without an owner record.
   */
  private async threadsOfOthers(
    projectId: string,
    userId: string | null,
  ): Promise<[string, GovernanceEntry[]][]> {
    const contextKeys = new Set<string>();
    for (const key of await keys()) {
      if (typeof key !== "string") continue;
      for (const prefix of [THREAD_OWNER_PREFIX, STORED_THREAD_PREFIX]) {
        if (key.startsWith(`${prefix}${projectId}-`)) {
          contextKeys.add(key.slice(prefix.length));
        }
      }
    }
    const found: [string, GovernanceEntry[]][] = [];
    for (const contextKey of contextKeys) {
      if (await this.isOpenTo(contextKey, userId)) continue;
      const stored = await this.inner.loadGovernanceThread(contextKey);
      // Not purging is better than purging what cannot be put back.
      if (!stored.success) throw stored.error;
      if (stored.value.length > 0) found.push([contextKey, stored.value]);
    }
    return found;
  }

  /**
   * The project's cached workspace when it was recorded for another sign-in,
   * held so it can be put back after the purge; undefined when the user may
   * remove it. The owner rule is the one used for threads.
   */
  private async workspaceOfOther(
    projectId: string,
    userId: string | null,
  ): Promise<{ value: unknown } | undefined> {
    const value = await get<unknown>(WORKSPACE_KEY_PREFIX + projectId);
    if (value === undefined) return undefined;
    const stamps =
      await get<Record<string, { ownerId?: string } | undefined>>(
        LIFT_STAMP_KEY,
      );
    const owner =
      stamps?.[projectId]?.ownerId ?? (await this.fallbackOwner()) ?? NO_OWNER;
    return owner === NO_OWNER || owner === userId ? undefined : { value };
  }

  private async currentUser(): Promise<string | null> {
    const userId = await this.userIdSource();
    if (userId !== null) this.lastUserId = userId;
    return userId;
  }

  private async isOpenTo(
    contextKey: string,
    userId: string | null,
  ): Promise<boolean> {
    const recorded = await get<string>(THREAD_OWNER_PREFIX + contextKey);
    const owner = recorded ?? (await this.fallbackOwner()) ?? NO_OWNER;
    return owner === NO_OWNER || owner === userId;
  }

  /** An empty thread can be taken over; its recorded owner holds nothing. */
  private async holdsOthersThread(
    contextKey: string,
    userId: string | null,
  ): Promise<boolean> {
    if (await this.isOpenTo(contextKey, userId)) return false;
    const stored = await this.inner.loadGovernanceThread(contextKey);
    return !stored.success || stored.value.length > 0;
  }
}
