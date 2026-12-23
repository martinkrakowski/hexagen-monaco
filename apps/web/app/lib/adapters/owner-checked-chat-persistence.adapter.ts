import { del, get, set } from "idb-keyval";
import type {
  ChatMessage,
  ChatPersistencePort,
  GovernanceEntry,
} from "@hexagen/local-llm";
import type { Result } from "@hexagen/shared";
import { UNCONFIRMED_OWNER_MESSAGE } from "../unconfirmed-owner";
import { defaultUserIdSource } from "./http-owner-document.adapter";

const THREAD_OWNER_PREFIX = "hexagen:governance-owner:";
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
 * of the saved-projects cache. Chat history and project purges pass through.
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

  purgeProjectData(projectId: string): Promise<Result<void>> {
    return this.inner.purgeProjectData(projectId);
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

  async saveGovernanceThread(
    contextKey: string,
    entries: GovernanceEntry[],
  ): Promise<Result<void>> {
    try {
      const writer = (await this.currentUser()) ?? this.lastUserId;
      if (
        this.withheld.has(contextKey) ||
        (await this.holdsOthersThread(contextKey, writer))
      ) {
        return failure();
      }
      // Recorded before the entries, so that they are never there without it.
      await set(THREAD_OWNER_PREFIX + contextKey, writer ?? NO_OWNER);
    } catch (cause) {
      return { success: false, error: cause };
    }
    return this.inner.saveGovernanceThread(contextKey, entries);
  }

  async clearGovernanceThread(contextKey: string): Promise<Result<void>> {
    try {
      const writer = (await this.currentUser()) ?? this.lastUserId;
      if (await this.holdsOthersThread(contextKey, writer)) return failure();
      const cleared = await this.inner.clearGovernanceThread(contextKey);
      if (cleared.success) await del(THREAD_OWNER_PREFIX + contextKey);
      return cleared;
    } catch (cause) {
      return { success: false, error: cause };
    }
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
