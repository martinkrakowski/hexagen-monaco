import type { GovernanceEntry } from "@hexagen/local-llm";
import {
  DOCUMENT_ID_PATTERN,
  UUID_PATTERN,
} from "./http-owner-document.adapter";

/**
 * How a governance thread is addressed and written as a server document, and
 * how two copies of one thread are put together. No storage, no network.
 */

const DOCUMENT_VERSION = 1;
const UUID_LENGTH = 36;
const HASH_MARK = "sha256:";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The project a context key belongs to: keys are `<projectId>-<contextKey>`
 * (scope-governance-key.ts). Null for the `unsaved-` scope and for keys written
 * before threads were scoped; those never leave the browser.
 */
export function projectIdOfThread(contextKey: string): string | null {
  const projectId = contextKey.slice(0, UUID_LENGTH);
  return UUID_PATTERN.test(projectId) &&
    contextKey[UUID_LENGTH] === "-" &&
    contextKey.length > UUID_LENGTH + 1
    ? projectId
    : null;
}

/**
 * The document id of a thread: its context key, or a hash of it under the same
 * project when the key does not fit the server's id pattern. Null when the
 * browser offers no hash function (a page that is not a secure context).
 */
export async function documentIdOfThread(
  projectId: string,
  contextKey: string,
): Promise<string | null> {
  const rest = contextKey.slice(projectId.length + 1);
  if (DOCUMENT_ID_PATTERN.test(contextKey) && !rest.startsWith(HASH_MARK)) {
    return contextKey;
  }
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) return null;
  const digest = await subtle.digest(
    "SHA-256",
    new TextEncoder().encode(contextKey),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${projectId}-${HASH_MARK}${hex}`;
}

/** The entries of a stored thread, or null when the value is not a thread. */
export function readEntries(value: unknown): GovernanceEntry[] | null {
  if (!Array.isArray(value)) return null;
  const entries: GovernanceEntry[] = [];
  for (const item of value as unknown[]) {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      item.id === "" ||
      typeof item.questionLabel !== "string" ||
      typeof item.answer !== "string"
    ) {
      return null;
    }
    entries.push({
      id: item.id,
      questionLabel: item.questionLabel,
      answer: item.answer,
    });
  }
  return entries;
}

export function toDocumentPayload(
  contextKey: string,
  entries: GovernanceEntry[],
): unknown {
  return { schemaVersion: DOCUMENT_VERSION, contextKey, entries };
}

const hasOnlyKeys = (value: unknown, keys: string[]): boolean =>
  isRecord(value) && Object.keys(value).every((key) => keys.includes(key));

/**
 * The entries in a server payload, or null when it is not this thread's. The
 * payload names its context key, so a hashed id is checked too. One with a field
 * this version does not know is not read either: saving it again would drop it.
 */
export function fromDocumentPayload(
  payload: unknown,
  contextKey: string,
): GovernanceEntry[] | null {
  if (
    !isRecord(payload) ||
    !hasOnlyKeys(payload, ["schemaVersion", "contextKey", "entries"]) ||
    payload.schemaVersion !== DOCUMENT_VERSION ||
    payload.contextKey !== contextKey ||
    !Array.isArray(payload.entries) ||
    !payload.entries.every((entry) =>
      hasOnlyKeys(entry, ["id", "questionLabel", "answer"]),
    )
  ) {
    return null;
  }
  return readEntries(payload.entries);
}

export function sameEntry(a: GovernanceEntry, b: GovernanceEntry): boolean {
  return (
    a.id === b.id &&
    a.questionLabel === b.questionLabel &&
    a.answer === b.answer
  );
}

export function sameThread(
  a: GovernanceEntry[],
  b: GovernanceEntry[],
): boolean {
  return (
    a.length === b.length &&
    a.every((entry, i) => {
      const other = b[i];
      return other !== undefined && sameEntry(entry, other);
    })
  );
}

/** The entries of `after` that `before` lacks or holds with another content. */
export function changedEntries(
  before: GovernanceEntry[],
  after: GovernanceEntry[],
): GovernanceEntry[] {
  return after.filter(
    (entry) => !before.some((known) => sameEntry(known, entry)),
  );
}

/** `thread` with each entry replaced by its new content, or added at the end. */
export function withEntries(
  thread: GovernanceEntry[],
  entries: GovernanceEntry[],
): GovernanceEntry[] {
  const result = [...thread];
  for (const entry of entries) {
    const index = result.findIndex((known) => known.id === entry.id);
    if (index === -1) result.push(entry);
    else result[index] = entry;
  }
  return result;
}

/**
 * The server's thread plus what only this browser has. Entries the server lacks
 * are added at the end. When both hold an entry with different content, the
 * server's stays; if this browser's was changed since the last sync
 * (`unsentIds`) it is kept as an entry of its own, unless one of the two simply
 * has no answer yet.
 */
export function mergeThreads(
  server: GovernanceEntry[],
  local: GovernanceEntry[],
  unsentIds: readonly string[],
): GovernanceEntry[] {
  const result = [...server];
  for (const entry of local) {
    const index = result.findIndex((known) => known.id === entry.id);
    const twin = result[index];
    if (twin === undefined) {
      result.push(entry);
      continue;
    }
    if (!unsentIds.includes(entry.id) || sameEntry(twin, entry)) continue;
    if (twin.questionLabel === entry.questionLabel) {
      if (entry.answer === "") continue;
      if (twin.answer === "") {
        result[index] = entry;
        continue;
      }
    }
    let copy = 2;
    // Free on both sides: a later local entry may already carry a number.
    const taken = (id: string) =>
      [...result, ...local].some((known) => known.id === id);
    while (taken(`${entry.id}~${copy}`)) copy++;
    result.push({ ...entry, id: `${entry.id}~${copy}` });
  }
  return result;
}
