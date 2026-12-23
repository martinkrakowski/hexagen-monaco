import { get, update } from "idb-keyval";

const GOVERNANCE_SYNC_KEY = "hexagen:governance-sync";

/** Far more than people ask; checked before writing too, so never exceeded. */
const MAX_STAMPS = 20_000;
const MAX_UNSENT = 20_000;
const MAX_TEXT_LENGTH = 4_096;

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
    // Array.from: `every` alone passes over the holes of a sparse array.
    !Array.from(unsent).every((id) => typeof id === "string") ||
    !(discarded === undefined || discarded === true)
  ) {
    return null;
  }
  return { ownerId, rev, unsent, ...(discarded ? { discarded } : {}) };
}

/**
 * Throws when the record is larger than any this store writes. Not one stamp is
 * dropped for its size: that would lose which user a thread belongs to.
 */
function requireBounded(stamps: Map<unknown, unknown>): void {
  const short = (text: unknown) =>
    typeof text !== "string" || text.length <= MAX_TEXT_LENGTH;
  const fits =
    stamps.size <= MAX_STAMPS &&
    [...stamps].every(([key, value]) => {
      const { ownerId, unsent } = (value ?? {}) as Record<string, unknown>;
      const ids: unknown[] = Array.isArray(unsent) ? unsent : [];
      return (
        short(key) &&
        short(ownerId) &&
        ids.length <= MAX_UNSENT &&
        ids.every(short)
      );
    });
  if (!fits) throw new Error("governance stamps too large");
}

/** Drops what is not a stamp: a thread without one is merged, never replaced. */
function readStamps(stored: unknown): Map<string, GovernanceStamp> {
  const stamps = new Map<string, GovernanceStamp>();
  if (!(stored instanceof Map)) return stamps;
  requireBounded(stored);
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
      requireBounded(stamps);
      return stamps;
    });
  }
}
