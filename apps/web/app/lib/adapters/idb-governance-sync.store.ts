import { get, update } from "idb-keyval";

const GOVERNANCE_SYNC_KEY = "hexagen:governance-sync";

/**
 * What this browser knows about the server copy of one governance thread. A
 * thread without a stamp has never been on the server as far as this browser
 * knows.
 */
export interface GovernanceStamp {
  /** The signed-in user the server copy belongs to. */
  ownerId: string;
  /** The server revision last seen; null while no server copy is confirmed. */
  rev: number | null;
  /** Ids of the entries changed here that the server does not have yet. */
  unsent: string[];
  /** Discarded here; the server copy at `rev` is still to be deleted. */
  discarded?: true;
}

export interface GovernanceStampStore {
  /** All stamps by context key. Rejects when they cannot be read. */
  readAll(): Promise<Map<string, GovernanceStamp>>;
  /** Changes the stamps in one step. Rejects when they cannot be written. */
  change(apply: (stamps: Map<string, GovernanceStamp>) => void): Promise<void>;
}

/** The value as a stamp, with the known fields only; null when it is none. */
function asStamp(value: unknown): GovernanceStamp | null {
  if (typeof value !== "object" || value === null) return null;
  const { ownerId, rev, unsent, discarded } = value as Record<string, unknown>;
  if (
    typeof ownerId !== "string" ||
    ownerId === "" ||
    !(rev === null || (typeof rev === "number" && rev >= 0)) ||
    !(rev === null || Number.isSafeInteger(rev)) ||
    !Array.isArray(unsent) ||
    !unsent.every((id) => typeof id === "string") ||
    !(discarded === undefined || discarded === true)
  ) {
    return null;
  }
  return { ownerId, rev, unsent, ...(discarded ? { discarded } : {}) };
}

/** Drops what is not a stamp: a thread without one is merged, never replaced. */
function readStamps(stored: unknown): Map<string, GovernanceStamp> {
  const stamps = new Map<string, GovernanceStamp>();
  if (!(stored instanceof Map)) return stamps;
  for (const [key, value] of stored as Map<unknown, unknown>) {
    const stamp = asStamp(value);
    if (typeof key === "string" && stamp !== null) stamps.set(key, stamp);
  }
  return stamps;
}

/** One IndexedDB record for all threads, so a change is one transaction. */
export class IDBGovernanceSyncStore implements GovernanceStampStore {
  async readAll(): Promise<Map<string, GovernanceStamp>> {
    return readStamps(await get<unknown>(GOVERNANCE_SYNC_KEY));
  }

  async change(
    apply: (stamps: Map<string, GovernanceStamp>) => void,
  ): Promise<void> {
    await update<unknown>(GOVERNANCE_SYNC_KEY, (stored: unknown) => {
      const stamps = readStamps(stored);
      apply(stamps);
      return stamps;
    });
  }
}
