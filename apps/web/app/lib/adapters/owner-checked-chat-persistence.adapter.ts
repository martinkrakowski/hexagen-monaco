import { del, get, set } from "idb-keyval";
import type {
  ChatMessage,
  ChatPersistencePort,
  GovernanceEntry,
} from "@hexagen/local-llm";
import type { Result } from "@hexagen/shared";
import { defaultUserIdSource } from "./http-owner-document.adapter";

const THREAD_OWNER_PREFIX = "hexagen:governance-owner:";
/** Recorded for a thread written with nobody signed in. */
const NO_OWNER = "";

const failure = (): { success: false; error: Error } => ({
  success: false,
  error: new Error("this thread belongs to another sign-in"),
});

/**
 * Checks the owner of a governance thread before the browser copy is read or
 * replaced. A thread from before owners were recorded counts as the owner of
 * the saved-projects cache. Chat history and project purges pass through.
 */
export class OwnerCheckedChatPersistence implements ChatPersistencePort {
  /** The last user id the session gave this tab; used for writes only. */
  private lastUserId: string | null = null;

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
      if (!(await this.isOpenTo(contextKey, userId))) {
        return { success: true, value: [] };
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
      if (await this.holdsOthersThread(contextKey, writer)) return failure();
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
