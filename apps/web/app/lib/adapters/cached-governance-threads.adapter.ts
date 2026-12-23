import type {
  ChatMessage,
  ChatPersistencePort,
  GovernanceEntry,
} from "@hexagen/local-llm";
import type { LoggerPort, Result } from "@hexagen/shared";
import { getActiveTenantId } from "../active-tenant";
import {
  MAX_PAYLOAD_LENGTH,
  REMOTE_REQUEST_TIMEOUT_MS,
  UUID_PATTERN,
  defaultUserIdSource,
  resetCachedUserId,
} from "./http-owner-document.adapter";
import type { HttpOwnerDocumentAdapter } from "./http-owner-document.adapter";
import {
  changedEntries,
  documentIdOfThread,
  fromDocumentPayload,
  mergeThreads,
  projectIdOfThread,
  readEntries,
  sameThread,
  toDocumentPayload,
  withEntries,
} from "./governance-thread-document";
import type {
  GovernanceStamp,
  GovernanceStampStore,
} from "./idb-governance-sync.store";
import type { GovernanceThreadSync } from "./governance-thread-sync";
import { SerialQueue } from "./serial-queue";

/** Where a thread's server copy is, for the signed-in user. */
interface Address {
  userId: string;
  projectId: string;
  contextKey: string;
  documentId: string;
}

/** Steps on the browser copy that an owner check must treat apart. */
export interface BrowserCopy {
  /** Removes a synced copy, whoever wrote it, when another user signs in. */
  remove(contextKey: string): Promise<Result<void>>;
  /** Reads what a save is about to change. */
  readForSave(contextKey: string): Promise<Result<GovernanceEntry[]>>;
}

type ServerThread =
  | { state: "found"; entries: GovernanceEntry[]; rev: number }
  | { state: "absent" }
  | { state: "unreadable" }
  | { state: "unknown" };

const failure = (message: string): { success: false; error: Error } => ({
  success: false,
  error: new Error(message),
});

/** Whether this browser sent every entry the server copy holds. */
const wroteAll = (stamp: GovernanceStamp, entries: GovernanceEntry[]) =>
  entries.every((entry) => stamp.unsent.includes(entry.id));

/**
 * Governance threads on the server, with the browser copy as the cache. Chat
 * history is handed to the browser adapter unchanged.
 *
 * - Only threads of a saved project take part, and only for a signed-in user in
 *   the personal tenant (as for the editor workspace). Everything else stays in
 *   the browser as before.
 * - A thread that exists only in the browser is not uploaded by opening it; it
 *   is sent, as a whole, when an entry is added or changed.
 * - Two queues per project: `local` for the short IndexedDB steps, `remote` for
 *   everything that waits for the server. A save is in the browser before any
 *   request is made.
 */
export class CachedGovernanceThreadsAdapter
  implements ChatPersistencePort, GovernanceThreadSync
{
  private readonly local = new SerialQueue();
  private readonly remote = new SerialQueue();
  /** The entries last handed to, or taken from, the caller per thread. */
  private readonly shown = new Map<string, GovernanceEntry[]>();
  /** Counts the discards per project and per thread; what one overtook adopts nothing. */
  private readonly discards = new Map<string, number>();
  private readonly deviceOnly = new Set<string>();
  private readonly listeners = new Set<() => void>();
  /** The user whose session last answered; the stamps of others are cleared. */
  private currentUserId: string | null = null;

  constructor(
    private readonly cache: ChatPersistencePort,
    private readonly stamps: GovernanceStampStore,
    private readonly documents: HttpOwnerDocumentAdapter,
    private readonly logger: LoggerPort,
    private readonly tenantIdSource: () => string | null = getActiveTenantId,
    private readonly userIdSource: () => Promise<
      string | null
    > = defaultUserIdSource,
    private readonly userIdTimeoutMs: number = REMOTE_REQUEST_TIMEOUT_MS,
    /** The browser copy where this adapter acts for itself, not for a view. */
    private readonly browser: BrowserCopy = {
      remove: (contextKey) => cache.clearGovernanceThread(contextKey),
      readForSave: (contextKey) => cache.loadGovernanceThread(contextKey),
    },
  ) {}

  loadChatHistory(): Promise<Result<ChatMessage[]>> {
    return this.cache.loadChatHistory();
  }

  saveChatHistory(messages: ChatMessage[]): Promise<Result<void>> {
    return this.cache.saveChatHistory(messages);
  }

  clearChatHistory(): Promise<Result<void>> {
    return this.cache.clearChatHistory();
  }

  isKeptOnThisDeviceOnly(contextKey: string): boolean {
    return this.deviceOnly.has(contextKey);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async loadGovernanceThread(
    contextKey: string,
  ): Promise<Result<GovernanceEntry[]>> {
    const projectId = projectIdOfThread(contextKey);
    if (projectId === null) return this.cache.loadGovernanceThread(contextKey);
    const discardsAtStart = this.discardCount(projectId, contextKey);
    try {
      return await this.remote.run(projectId, async () => {
        const address = await this.addressOf(projectId, contextKey);
        const before = (await this.stamps.readAll()).get(contextKey);
        const server: ServerThread =
          address === null
            ? { state: "unknown" }
            : await this.readServer(address);
        return this.local.run(projectId, async () => {
          if (this.discardCount(projectId, contextKey) !== discardsAtStart) {
            return { success: true, value: [] };
          }
          const { thread, unsent } = await this.reconcile(
            contextKey,
            address,
            server,
            before,
          );
          const entries = thread.success ? readEntries(thread.value) : null;
          if (entries !== null) this.shown.set(contextKey, entries);
          if (unsent) this.sendLater(projectId, contextKey);
          return thread;
        });
      });
    } catch (cause) {
      this.logger.warn(
        "governance thread: load fell back to the browser copy",
        {
          error: cause,
        },
      );
      return this.cache.loadGovernanceThread(contextKey);
    }
  }

  /**
   * Stores what the caller changed since it last loaded or saved this thread,
   * and leaves every other stored entry alone: the caller may not have seen an
   * entry that came from another device in the meantime. Saving a thread that
   * was only opened therefore writes nothing and sends nothing.
   */
  async saveGovernanceThread(
    contextKey: string,
    entries: GovernanceEntry[],
  ): Promise<Result<void>> {
    const projectId = projectIdOfThread(contextKey);
    if (projectId === null) {
      return this.cache.saveGovernanceThread(contextKey, entries);
    }
    let changed = false;
    try {
      const saved = await this.local.run(
        projectId,
        async (): Promise<Result<void>> => {
          const stored = await this.browser.readForSave(contextKey);
          if (!stored.success) return stored;
          const current = readEntries(stored.value);
          if (current === null) {
            // Not a thread this adapter can compare: browser only, as given.
            return this.cache.saveGovernanceThread(contextKey, entries);
          }
          const changes = changedEntries(
            this.shown.get(contextKey) ?? current,
            entries,
          );
          if (changes.length === 0) return { success: true, value: undefined };

          const stamp = (await this.stamps.readAll()).get(contextKey);
          if (stamp !== undefined) {
            if (
              this.currentUserId !== null &&
              stamp.ownerId !== this.currentUserId
            ) {
              return failure(
                "this thread holds unsent entries of another user",
              );
            }
            // Before the entries: a stamp that names too much is harmless, one
            // that names too little lets the next load drop them.
            await this.setStamp(contextKey, {
              ownerId: stamp.ownerId,
              rev: stamp.rev,
              unsent: [
                ...new Set([
                  // What a discard kept track of is gone from the browser.
                  ...(stamp.discarded ? [] : stamp.unsent),
                  ...changes.map((e) => e.id),
                ]),
              ],
            });
          }
          const written = await this.cache.saveGovernanceThread(
            contextKey,
            withEntries(current, changes),
          );
          if (written.success) {
            this.shown.set(contextKey, entries);
            changed = true;
          }
          return written;
        },
      );
      if (changed) this.sendLater(projectId, contextKey);
      return saved;
    } catch (cause) {
      return { success: false, error: cause };
    }
  }

  async clearGovernanceThread(contextKey: string): Promise<Result<void>> {
    const projectId = projectIdOfThread(contextKey);
    if (projectId === null) return this.cache.clearGovernanceThread(contextKey);
    let known = false;
    try {
      const cleared = await this.local.run(projectId, async () => {
        this.countDiscard(contextKey);
        known = (await this.stamps.readAll()).has(contextKey);
        const result = await this.cache.clearGovernanceThread(contextKey);
        // A refused clear must not mark the owner's server copy.
        if (result.success) {
          await this.markDiscarded((key) => key === contextKey);
        }
        return result;
      });
      if (!cleared.success) return cleared;
      const deleted = await this.remote.run(projectId, () =>
        known
          ? this.deleteDiscarded(projectId, contextKey)
          : this.deleteUnknown(projectId, contextKey),
      );
      return deleted
        ? cleared
        : failure("the thread was not deleted on the server");
    } catch (cause) {
      return { success: false, error: cause };
    }
  }

  /**
   * Discards a project's data: the browser's first, then its threads on the
   * server. The result says whether both are gone. A server copy this browser
   * knows of and could not delete keeps its stamp, and the next load of that
   * thread deletes it.
   */
  async purgeProjectData(projectId: string): Promise<Result<void>> {
    const purged = await this.local.run(projectId, async () => {
      this.countDiscard(projectId);
      try {
        await this.markDiscarded((key) => projectIdOfThread(key) === projectId);
      } catch (cause) {
        this.logger.warn("governance threads: discard could not be recorded", {
          error: cause,
        });
      }
      return this.cache.purgeProjectData(projectId);
    });
    if (!UUID_PATTERN.test(projectId)) return purged;
    try {
      const deleted = await this.remote.run(projectId, () =>
        this.purgeServer(projectId),
      );
      if (purged.success && !deleted) {
        return failure("not every governance thread was deleted on the server");
      }
      return purged;
    } catch (cause) {
      return purged.success ? { success: false, error: cause } : purged;
    }
  }

  /**
   * Brings the browser copy and the server's answer together. Returns the
   * thread to show and whether it holds entries to send. The server copy is the
   * truth for a thread with nothing unsent; unsent entries are merged into it.
   * `before` is the stamp from before the server was asked. Runs in `local`.
   */
  private async reconcile(
    contextKey: string,
    address: Address | null,
    server: ServerThread,
    before: GovernanceStamp | undefined,
  ): Promise<{ thread: Result<GovernanceEntry[]>; unsent: boolean }> {
    const show = (value: GovernanceEntry[], unsent = false) => ({
      thread: { success: true as const, value },
      unsent,
    });
    const stored = await this.cache.loadGovernanceThread(contextKey);
    const mine = stored.success ? readEntries(stored.value) : null;
    if (address === null || mine === null) {
      return { thread: stored, unsent: false };
    }
    const stamp = (await this.stamps.readAll()).get(contextKey);
    if (stamp !== undefined && stamp.ownerId !== address.userId) {
      // Unsent entries of another user: kept for them, not shown here.
      return show([]);
    }
    const discardedMeanwhile =
      before !== undefined &&
      !before.discarded &&
      (stamp === undefined || stamp.discarded);
    // Discarded in another tab, whose answer is newer than the server's.
    if (discardedMeanwhile || server.state === "unknown") return show(mine);
    if (server.state === "unreadable") {
      this.setDeviceOnly(contextKey, true);
      return show(mine);
    }

    if (server.state === "absent") {
      if (stamp === undefined) return show(mine);
      if (stamp.discarded) {
        await this.setStamp(contextKey, null);
        return show(mine);
      }
      const unsent = stamp.unsent.length > 0;
      // With nothing unsent it was deleted elsewhere, or the database is a new
      // one: the browser copy stays, as a thread that is only in this browser.
      await this.setStamp(contextKey, unsent ? { ...stamp, rev: null } : null);
      return show(mine, unsent);
    }

    if (
      stamp?.discarded &&
      (stamp.rev === server.rev ||
        (stamp.rev === null && wroteAll(stamp, server.entries)))
    ) {
      this.laterRemote(address.projectId, async () => {
        await this.deleteDiscarded(address.projectId, contextKey);
      });
      return show([]);
    }

    let next: GovernanceEntry[];
    if (stamp !== undefined && stamp.unsent.length === 0) next = server.entries;
    else if (stamp !== undefined && stamp.rev === server.rev) next = mine;
    else {
      // Without a stamp nothing here is known to be on the server.
      const unsent = stamp?.unsent ?? mine.map((entry) => entry.id);
      next = mergeThreads(server.entries, mine, unsent);
    }

    // Entries before the stamp: interrupted here, the next load sees the old
    // revision and merges again, which changes nothing.
    if (!sameThread(next, mine)) {
      const written = await this.cache.saveGovernanceThread(contextKey, next);
      if (!written.success) return show(next);
    }
    const unsentIds = changedEntries(server.entries, next).map((e) => e.id);
    await this.setStamp(contextKey, {
      ownerId: address.userId,
      rev: server.rev,
      unsent: unsentIds,
    });
    if (unsentIds.length === 0) this.setDeviceOnly(contextKey, false);
    return show(next, unsentIds.length > 0);
  }

  /**
   * Sends the stored thread. On a conflict the server's thread is loaded, what
   * it lacks is added to it, and the result is sent once more; after a second
   * conflict the thread stays in the browser and the view is told. Called after
   * a save, or after a load that found something unsent. Runs in `remote`.
   */
  private async send(projectId: string, contextKey: string): Promise<void> {
    const discardsAtStart = this.discardCount(projectId, contextKey);
    const address = await this.addressOf(projectId, contextKey);
    if (address === null) return;
    for (let attempt = 1; ; attempt++) {
      const job = await this.local.run(projectId, () =>
        this.takeUnsent(address),
      );
      if (job === null) return;
      const payload = toDocumentPayload(contextKey, job.entries);
      if (JSON.stringify(payload).length > MAX_PAYLOAD_LENGTH) {
        this.logger.warn(
          `governance thread ${address.documentId} not sent: over ${MAX_PAYLOAD_LENGTH} characters`,
        );
        return;
      }
      const written = await this.documents.write(
        address.userId,
        address.documentId,
        payload,
        projectId,
        job.stamp.rev === null
          ? { createOnly: true }
          : { ifMatch: job.stamp.rev },
      );
      if (written.ok) {
        await this.local.run(projectId, () =>
          this.confirmSent(address, job.entries, written.rev),
        );
        return;
      }
      if (written.reason === "unauthenticated") resetCachedUserId();
      const deletedElsewhere =
        written.reason === "not_found" &&
        written.status === 404 &&
        job.stamp.rev !== null;
      if (written.reason !== "conflict" && !deletedElsewhere) {
        this.logger.warn(
          `governance thread ${address.documentId} not sent: ${written.message}`,
        );
        return;
      }
      if (attempt === 2) break;
      const server = await this.readServer(address);
      if (server.state === "unknown") break;
      const before = job.stamp;
      await this.local.run(projectId, async () => {
        if (this.discardCount(projectId, contextKey) !== discardsAtStart)
          return;
        await this.reconcile(contextKey, address, server, before);
      });
      if (server.state === "unreadable") return;
    }
    this.logger.warn(
      `governance thread ${address.documentId}: changed elsewhere twice, kept in this browser`,
    );
    this.setDeviceOnly(contextKey, true);
  }

  /** The thread to send, or null when nothing is unsent. Runs in `local`. */
  private async takeUnsent(
    address: Address,
  ): Promise<{ entries: GovernanceEntry[]; stamp: GovernanceStamp } | null> {
    const { contextKey, userId } = address;
    let stamp = (await this.stamps.readAll()).get(contextKey);
    if (stamp !== undefined) {
      if (stamp.ownerId !== userId || stamp.unsent.length === 0) return null;
      if (stamp.discarded) return null;
    }
    const stored = await this.cache.loadGovernanceThread(contextKey);
    const entries = stored.success ? readEntries(stored.value) : null;
    if (entries === null || entries.length === 0) return null;
    // A first write carries every entry: the stamp names them all, so that a
    // later discard can tell this write from another device's.
    if (stamp === undefined || stamp.rev === null) {
      stamp = { ownerId: userId, rev: null, unsent: entries.map((e) => e.id) };
      await this.setStamp(contextKey, stamp);
    }
    return { entries, stamp };
  }

  /** Records what a write put on the server. Runs in `local`. */
  private async confirmSent(
    address: Address,
    sent: GovernanceEntry[],
    rev: number,
  ): Promise<void> {
    const { contextKey, userId } = address;
    const stamp = (await this.stamps.readAll()).get(contextKey);
    const stored = await this.cache.loadGovernanceThread(contextKey);
    const current = (stored.success && readEntries(stored.value)) || [];
    if (stamp === undefined || stamp.discarded) {
      // Discarded while the request was out: what it wrote is to be deleted, or
      // replaced when the thread has been started again since.
      await this.setStamp(contextKey, {
        ownerId: userId,
        rev,
        unsent: current.map((e) => e.id),
        ...(current.length === 0 ? { discarded: true } : {}),
      });
      if (current.length === 0) {
        this.laterRemote(address.projectId, async () => {
          await this.deleteDiscarded(address.projectId, contextKey);
        });
      }
      return;
    }
    // A save during the request has queued a send of its own for these.
    const later = new Set(changedEntries(sent, current).map((e) => e.id));
    await this.setStamp(contextKey, {
      ownerId: userId,
      rev,
      unsent: stamp.unsent.filter((id) => later.has(id)),
    });
    this.setDeviceOnly(contextKey, false);
  }

  /**
   * Deletes the server copy of a discarded thread. False while a copy may be
   * left there; the marker then stays for the next load. Runs in `remote`.
   */
  private async deleteDiscarded(
    projectId: string,
    contextKey: string,
  ): Promise<boolean> {
    const stamp = (await this.stamps.readAll()).get(contextKey);
    if (!stamp?.discarded) return true;
    const address = await this.addressOf(projectId, contextKey);
    if (address === null || stamp.ownerId !== address.userId) return false;
    let { rev } = stamp;
    if (rev === null) {
      // The answer to the first write never came: ask what is there. A thread
      // with entries this browser did not send is another device's.
      const server = await this.readServer(address);
      if (server.state === "found") {
        if (wroteAll(stamp, server.entries)) rev = server.rev;
      } else if (server.state !== "absent") return false;
    }
    // Refused: the next load decides. It deletes the same revision, and shows
    // one that another device has written since.
    const { userId, documentId } = address;
    if (rev !== null && !(await this.deleteCopy(userId, documentId, rev)).ok) {
      return false;
    }
    await this.dropMarkers(projectId, (key) => key === contextKey);
    return true;
  }

  /**
   * Deletes a thread this browser has no stamp of. False when the server copy
   * may be left. Runs in `remote`.
   */
  private async deleteUnknown(
    projectId: string,
    contextKey: string,
  ): Promise<boolean> {
    const address = await this.addressOf(projectId, contextKey);
    // An organization's threads are in the browser only.
    if (address === null) return this.tenantIdSource() !== null;
    const server = await this.readServer(address);
    if (server.state !== "found") return server.state === "absent";
    return (
      await this.deleteCopy(address.userId, address.documentId, server.rev)
    ).ok;
  }

  private async deleteCopy(userId: string, documentId: string, rev: number) {
    const deleted = await this.documents.delete(userId, documentId, rev);
    if (!deleted.ok) {
      this.logger.warn(
        `governance thread ${documentId} not deleted on the server: ${deleted.message}`,
      );
    }
    return deleted;
  }

  /** Deletes the project's threads on the server. Runs in `remote`. */
  private async purgeServer(projectId: string): Promise<boolean> {
    const userId = await this.signedInUser();
    if (userId === null) {
      // Signed out, what the server holds for this project is not known.
      if (this.tenantIdSource() === null) return false;
      // Complete only if this browser knows of nothing left on the server.
      return ![...(await this.stamps.readAll()).keys()].some(
        (contextKey) => projectIdOfThread(contextKey) === projectId,
      );
    }
    const listed = await this.documents.list(userId, projectId);
    if (!listed.ok) {
      this.logger.warn(
        `governance threads of ${projectId} not listed for the discard: ${listed.message}`,
      );
      return false;
    }
    let complete = true;
    for (const document of listed.documents) {
      const deleted = await this.deleteCopy(userId, document.id, document.rev);
      if (deleted.ok) continue;
      complete = false;
      if (deleted.reason !== "conflict") break;
    }
    if (complete) await this.dropMarkers(projectId, () => true);
    return complete;
  }

  private async readServer(address: Address): Promise<ServerThread> {
    const result = await this.documents.read(
      address.userId,
      address.documentId,
    );
    if (!result.ok) {
      if (result.reason === "not_found") return { state: "absent" };
      if (result.reason === "unauthenticated") resetCachedUserId();
      return { state: "unknown" };
    }
    const entries = fromDocumentPayload(result.payload, address.contextKey);
    if (entries === null) {
      this.logger.warn(
        `governance thread ${address.documentId}: the server copy is not readable`,
      );
      return { state: "unreadable" };
    }
    return { state: "found", entries, rev: result.rev };
  }

  /** Null when the thread has no place on the server right now. */
  private async addressOf(
    projectId: string,
    contextKey: string,
  ): Promise<Address | null> {
    const userId = await this.signedInUser();
    if (userId === null) return null;
    const documentId = await documentIdOfThread(projectId, contextKey);
    if (documentId === null) return null;
    return { userId, projectId, contextKey, documentId };
  }

  private async signedInUser(): Promise<string | null> {
    if (this.tenantIdSource() !== null) return null;
    const userId = await this.sessionUser();
    if (userId !== null && userId !== this.currentUserId) {
      await this.forgetOtherUsers(userId);
      this.currentUserId = userId;
    }
    return userId;
  }

  /** The session's user id, or null when it does not say in time. */
  private async sessionUser(): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.userIdTimeoutMs);
    });
    try {
      return await Promise.race([this.userIdSource(), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Another user has signed in: the browser copies of threads that the server
   * holds for someone else are removed. A thread with entries that never
   * reached the server is not: this browser has the only copy.
   */
  private async forgetOtherUsers(userId: string): Promise<void> {
    for (const [contextKey, seen] of await this.stamps.readAll()) {
      const projectId = projectIdOfThread(contextKey);
      if (seen.ownerId === userId || projectId === null) continue;
      await this.local.run(projectId, async () => {
        const stamp = (await this.stamps.readAll()).get(contextKey);
        if (
          stamp === undefined ||
          stamp.ownerId === userId ||
          stamp.discarded ||
          stamp.unsent.length > 0
        ) {
          return;
        }
        const cleared = await this.browser.remove(contextKey);
        if (!cleared.success) return;
        this.shown.delete(contextKey);
        await this.setStamp(contextKey, null);
      });
    }
  }

  /**
   * Turns the signed-in user's stamps of discarded threads into markers; those
   * of another user stay as they are. Runs in `local`.
   */
  private async markDiscarded(
    matches: (contextKey: string) => boolean,
  ): Promise<void> {
    for (const contextKey of [...this.shown.keys()]) {
      if (matches(contextKey)) this.shown.delete(contextKey);
    }
    for (const contextKey of [...this.deviceOnly]) {
      if (matches(contextKey)) this.setDeviceOnly(contextKey, false);
    }
    // Asked again, not remembered: another tab may have signed in someone else.
    resetCachedUserId();
    const owner = await this.sessionUser().catch(() => null);
    await this.stamps.change((stamps) => {
      for (const [contextKey, stamp] of [...stamps]) {
        if (!matches(contextKey) || stamp.ownerId !== owner) continue;
        // Also without a revision: a first write may have arrived unanswered,
        // and the ids it sent then say which server copy is this one.
        const unsent = stamp.rev === null ? stamp.unsent : [];
        stamps.set(contextKey, { ...stamp, unsent, discarded: true });
      }
    });
  }

  private async dropMarkers(
    projectId: string,
    matches: (contextKey: string) => boolean,
  ): Promise<void> {
    await this.stamps.change((stamps) => {
      for (const [contextKey, stamp] of [...stamps]) {
        if (
          stamp.discarded &&
          stamp.ownerId === this.currentUserId &&
          projectIdOfThread(contextKey) === projectId &&
          matches(contextKey)
        ) {
          stamps.delete(contextKey);
        }
      }
    });
  }

  private async setStamp(
    contextKey: string,
    stamp: GovernanceStamp | null,
  ): Promise<void> {
    await this.stamps.change((stamps) => {
      if (stamp === null) stamps.delete(contextKey);
      else stamps.set(contextKey, stamp);
    });
  }

  private countDiscard(projectIdOrKey: string): void {
    const count = this.discards.get(projectIdOrKey) ?? 0;
    this.discards.set(projectIdOrKey, count + 1);
  }

  private discardCount(projectId: string, contextKey: string): number {
    return (
      (this.discards.get(projectId) ?? 0) + (this.discards.get(contextKey) ?? 0)
    );
  }

  private sendLater(projectId: string, contextKey: string): void {
    this.laterRemote(projectId, () => this.send(projectId, contextKey));
  }

  private laterRemote(projectId: string, operation: () => Promise<void>): void {
    this.remote.run(projectId, operation).catch((cause: unknown) => {
      this.logger.warn("governance thread: a step with the server failed", {
        error: cause,
      });
    });
  }

  private setDeviceOnly(contextKey: string, value: boolean): void {
    if (this.deviceOnly.has(contextKey) === value) return;
    if (value) this.deviceOnly.add(contextKey);
    else this.deviceOnly.delete(contextKey);
    for (const listener of [...this.listeners]) listener();
  }
}
