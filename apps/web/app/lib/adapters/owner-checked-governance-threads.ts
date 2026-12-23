import type { ChatPersistencePort } from "@hexagen/local-llm";
import type { LoggerPort } from "@hexagen/shared";
import { CachedGovernanceThreadsAdapter } from "./cached-governance-threads.adapter";
import type { HttpOwnerDocumentAdapter } from "./http-owner-document.adapter";
import type { GovernanceStampStore } from "./idb-governance-sync.store";
import { OwnerCheckedChatPersistence } from "./owner-checked-chat-persistence.adapter";

export interface GovernanceThreadsParts {
  browser: ChatPersistencePort;
  fallbackOwner: () => Promise<string | null>;
  stamps: GovernanceStampStore;
  documents: HttpOwnerDocumentAdapter;
  logger: LoggerPort;
  tenantIdSource?: () => string | null;
  userIdSource?: () => Promise<string | null>;
}

/**
 * The server-backed governance threads over an owner-checked browser copy, so
 * that every read and replacement of that copy goes through the check.
 */
export function ownerCheckedGovernanceThreads(
  parts: GovernanceThreadsParts,
): CachedGovernanceThreadsAdapter {
  const checked = new OwnerCheckedChatPersistence(
    parts.browser,
    parts.fallbackOwner,
    parts.userIdSource,
  );
  return new CachedGovernanceThreadsAdapter(
    checked,
    parts.stamps,
    parts.documents,
    parts.logger,
    parts.tenantIdSource,
    parts.userIdSource,
    undefined,
    {
      remove: (contextKey) => parts.browser.clearGovernanceThread(contextKey),
      readForSave: (contextKey) => checked.loadForSave(contextKey),
    },
  );
}
