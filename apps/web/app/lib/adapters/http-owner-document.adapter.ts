import { fetchWithCsrf } from "../csrf-fetch";

/**
 * What every adapter over `/api/tenants/<owner>/documents/<kind>/<id>` needs:
 * the HTTP calls with their time limit and revisions, the signed-in user's id,
 * and the limits the server sets. The document kind is a constructor argument;
 * what a payload means is the caller's business.
 */

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Deep, key-order-independent comparison of two JSON values, treating
 * `undefined` as JSON does: absent in objects, `null` in arrays.
 */
export function samePayload(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null || typeof a !== "object") {
    return a === b;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false;
    const orNull = (v: unknown) => (v === undefined ? null : v);
    return a.every((av, i) => samePayload(orNull(av), orNull(b[i])));
  }
  const aKeys = Object.keys(a as Record<string, unknown>).filter(
    (k) => (a as Record<string, unknown>)[k] !== undefined,
  );
  const bKeys = Object.keys(b as Record<string, unknown>).filter(
    (k) => (b as Record<string, unknown>)[k] !== undefined,
  );
  if (aKeys.length !== bKeys.length) return false;
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  return aKeys.every(
    (k) => Object.hasOwn(bObj, k) && samePayload(aObj[k], bObj[k]),
  );
}

/**
 * Default userIdSource: fetches `GET /api/auth/session` once, reads `user.sub`,
 * caches the result in memory (a non-null id, or a 30 s null cache for a signed-
 * out / offline / failed session), and returns null otherwise.
 *
 * Concurrent callers share a single in-flight fetch; a signed-out answer is
 * cached for 30 s so an offline browser does not hammer `/api/auth/session` on
 * every save.
 */
let cachedUserId: string | undefined;
let nullUntil: number = 0;
let inFlight: Promise<string | null> | null = null;

export async function defaultUserIdSource(): Promise<string | null> {
  if (cachedUserId !== undefined) return cachedUserId;
  const now = Date.now();
  if (now < nullUntil) return null;
  if (inFlight !== null) return inFlight;
  inFlight = (async () => {
    try {
      const response = await fetch("/api/auth/session");
      if (!response.ok) {
        nullUntil = Date.now() + 30_000;
        return null;
      }
      const data = (await response.json()) as { user?: { sub?: unknown } };
      const sub = data?.user?.sub;
      if (typeof sub === "string" && sub.length > 0) {
        cachedUserId = sub;
        return sub;
      }
      nullUntil = Date.now() + 30_000;
      return null;
    } catch {
      nullUntil = Date.now() + 30_000;
      return null;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/**
 * Item 15: resets the cached user id so the next call to
 * `defaultUserIdSource` re-fetches `/api/auth/session`. Called when a remote
 * response is 401/403 — a tab whose session ended must stop addressing the
 * old account's URL. Clears all three caches: the id, the null-cache timer,
 * and the in-flight promise.
 */
export function resetCachedUserId(): void {
  cachedUserId = undefined;
  nullUntil = 0;
  inFlight = null;
}

/** Client copy of the server's id pattern (pinned by test to avoid drift). */
export const DOCUMENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
/** Client copy of the server's payload cap (UTF-16 code units). */
export const MAX_PAYLOAD_LENGTH = 2_000_000;

/**
 * Strip the RFC 7232 wrapper / weakness flag so an `ETag: "rev:<n>"` (or
 * `W/"rev:<n>"`) header becomes the bare integer rev. Returns null when the
 * header is absent or not in the expected form.
 */
function revFromEtag(etag: string | null): number | null {
  if (!etag) return null;
  const trimmed = etag.trim().replace(/^W\//, "").replaceAll('"', "");
  const match = /^rev:(\d+)$/.exec(trimmed);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export interface DocumentReadOk {
  ok: true;
  payload: unknown;
  rev: number;
  updatedAt: number;
}

export type DocumentReadResult =
  | DocumentReadOk
  | {
      ok: false;
      reason: "not_found" | "unauthenticated" | "rate_limited" | "error";
      status?: number;
      message: string;
    };

export interface WriteOk {
  ok: true;
  rev: number;
}

export type WriteResult =
  | WriteOk
  | {
      ok: false;
      reason: "conflict";
      serverRev?: number;
      message: string;
    }
  | { ok: false; reason: "too_large"; bodyLength: number; message: string }
  | {
      ok: false;
      reason: "not_found" | "unauthenticated" | "rate_limited" | "error";
      status?: number;
      message: string;
    };

export type DeleteResult =
  | { ok: true; deleted: boolean }
  | { ok: false; reason: "conflict"; serverRev?: number; message: string }
  | {
      ok: false;
      reason: "unauthenticated" | "rate_limited" | "error";
      status?: number;
      message: string;
    };

export interface DocumentRevision {
  id: string;
  rev: number;
}

export type ListResult =
  | { ok: true; documents: DocumentRevision[] }
  | {
      ok: false;
      reason: "unauthenticated" | "error";
      status?: number;
      message: string;
    };

/** Room for the fields around a payload in an answer of the server. */
const ENVELOPE_LENGTH = 1024;

/** Reads a JSON body, giving up once it is longer than any answer can be. */
async function readBoundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error("empty answer");
  // A UTF-16 code unit is at most three UTF-8 bytes.
  const maxBytes = (MAX_PAYLOAD_LENGTH + ENVELOPE_LENGTH) * 3;
  const decoder = new TextDecoder();
  let seen = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    seen += value.byteLength;
    if (seen > maxBytes) {
      await reader.cancel();
      throw new Error("answer too large");
    }
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text + decoder.decode()) as unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Longest one request to the server may take, from sending it to the end
 * of reading its answer. Shorter than DISCARD_LOAD_WAIT_MS, so that a load
 * or a discard waiting for another one's request sees it end first.
 */
export const REMOTE_REQUEST_TIMEOUT_MS = 8_000;

export class HttpOwnerDocumentAdapter {
  constructor(
    private readonly kind: string,
    private readonly fetchImpl: typeof fetch = fetchWithCsrf,
    private readonly timeoutMs: number = REMOTE_REQUEST_TIMEOUT_MS,
    private readonly boundedBodies: boolean = false,
  ) {}

  private documentUrlFor(ownerId: string, id: string): string {
    return `/api/tenants/${encodeURIComponent(ownerId)}/documents/${encodeURIComponent(this.kind)}/${encodeURIComponent(id)}`;
  }

  /**
   * Runs one request under the time limit. The signal aborts the request
   * when the limit passes; the race also ends the wait when the request
   * ignores the signal. A late answer is dropped.
   */
  private async withTimeout<T>(
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`timed out after ${this.timeoutMs} ms`));
      }, this.timeoutMs);
    });
    const request = run(controller.signal);
    // The loser of the race must not become an unhandled rejection.
    request.catch(() => {});
    try {
      return await Promise.race([request, timedOut]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * GET the remote document. Returns the payload and the
   * rev from the ETag. A 200 without a parseable ETag is an error. The rev
   * is NOT stored internally — callers pass it explicitly to `write`.
   */
  async read(ownerId: string, id: string): Promise<DocumentReadResult> {
    try {
      return await this.withTimeout(async (signal) => {
        const response = await this.fetchImpl(
          this.documentUrlFor(ownerId, id),
          {
            headers: { "Content-Type": "application/json" },
            signal,
          },
        );
        if (response.status === 401 || response.status === 403) {
          return {
            ok: false,
            reason: "unauthenticated",
            message: "Sign in required",
          };
        }
        if (response.status === 404) {
          return {
            ok: false,
            reason: "not_found",
            message: "Document not found",
          };
        }
        if (response.status === 429) {
          return {
            ok: false,
            reason: "rate_limited",
            message: "Rate limited",
          };
        }
        if (!response.ok) {
          return {
            ok: false,
            reason: "error",
            status: response.status,
            message: `Request failed (${response.status})`,
          };
        }
        const body = (await (this.boundedBodies
          ? readBoundedJson(response)
          : response.json())) as { payload: unknown; updatedAt: number };
        if (
          this.boundedBodies &&
          JSON.stringify(body.payload).length > MAX_PAYLOAD_LENGTH
        ) {
          throw new Error("payload too large");
        }
        const etag = response.headers.get("ETag");
        const rev = revFromEtag(etag);
        if (rev === null) {
          return {
            ok: false,
            reason: "error",
            status: response.status,
            message: "missing ETag",
          } as DocumentReadResult;
        }
        return {
          ok: true,
          payload: body.payload,
          rev,
          updatedAt: body.updatedAt,
        };
      });
    } catch (cause) {
      return {
        ok: false,
        reason: "error",
        status: 0,
        message: `Request failed: ${String(cause)}`,
      };
    }
  }

  /**
   * PUT the payload. The body always carries `projectId`. An
   * `If-Match: rev:<n>` header is sent only when the caller passes a
   * non-null `ifMatch`; a 409 is returned as a conflict without retry.
   */
  async write(
    ownerId: string,
    id: string,
    payload: unknown,
    projectId: string,
    precondition: { ifMatch: number } | { createOnly: true },
  ): Promise<WriteResult> {
    const body = JSON.stringify({ payload, projectId });
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if ("createOnly" in precondition) {
      headers["If-None-Match"] = "*";
    } else {
      headers["If-Match"] = `"rev:${precondition.ifMatch}"`;
    }
    try {
      return await this.withTimeout(async (signal) => {
        const response = await this.fetchImpl(
          this.documentUrlFor(ownerId, id),
          {
            method: "PUT",
            headers,
            body,
            signal,
          },
        );
        if (response.status === 401 || response.status === 403) {
          return {
            ok: false,
            reason: "unauthenticated",
            message: "Sign in required",
          };
        }
        if (response.status === 404 || response.status === 400) {
          return {
            ok: false,
            reason: "not_found",
            message: `Request failed (${response.status})`,
            status: response.status,
          };
        }
        if (response.status === 409 || response.status === 412) {
          return {
            ok: false,
            reason: "conflict",
            serverRev: revFromEtag(response.headers.get("ETag")) ?? undefined,
            message: "Document was updated elsewhere",
          };
        }
        if (response.status === 413) {
          return {
            ok: false,
            reason: "too_large",
            bodyLength: body.length,
            message: `Payload exceeds ${MAX_PAYLOAD_LENGTH} characters`,
          };
        }
        if (response.status === 429) {
          return {
            ok: false,
            reason: "rate_limited",
            message: "Rate limited",
          };
        }
        if (!response.ok) {
          return {
            ok: false,
            reason: "error",
            status: response.status,
            message: `Request failed (${response.status})`,
          };
        }
        const newRev = revFromEtag(response.headers.get("ETag"));
        if (newRev === null) {
          return {
            ok: false,
            reason: "error",
            status: response.status,
            message: "missing ETag",
          };
        }
        return { ok: true, rev: newRev };
      });
    } catch (cause) {
      return {
        ok: false,
        reason: "error",
        status: 0,
        message: `Request failed: ${String(cause)}`,
      };
    }
  }

  /**
   * GET the ids and revisions of this kind's documents of one project. An
   * answer with any row that is not such a document is an error as a whole.
   */
  async list(ownerId: string, projectId: string): Promise<ListResult> {
    const query = new URLSearchParams({ kind: this.kind, projectId });
    try {
      return await this.withTimeout(async (signal): Promise<ListResult> => {
        const response = await this.fetchImpl(
          `/api/tenants/${encodeURIComponent(ownerId)}/documents?${query.toString()}`,
          { signal },
        );
        if (response.status === 401 || response.status === 403) {
          return {
            ok: false,
            reason: "unauthenticated",
            message: "Sign in required",
          };
        }
        if (!response.ok) {
          return {
            ok: false,
            reason: "error",
            status: response.status,
            message: `Request failed (${response.status})`,
          };
        }
        const body = await readBoundedJson(response);
        const rows = isRecord(body) ? body.documents : undefined;
        if (!Array.isArray(rows)) throw new Error("not a document list");
        const documents = (rows as unknown[]).map((row): DocumentRevision => {
          if (
            !isRecord(row) ||
            row.kind !== this.kind ||
            row.projectId !== projectId ||
            typeof row.id !== "string" ||
            !DOCUMENT_ID_PATTERN.test(row.id) ||
            typeof row.rev !== "number" ||
            !Number.isSafeInteger(row.rev) ||
            row.rev < 0
          ) {
            throw new Error("not a document of this project");
          }
          return { id: row.id, rev: row.rev };
        });
        return { ok: true, documents };
      });
    } catch (cause) {
      return {
        ok: false,
        reason: "error",
        status: 0,
        message: `Request failed: ${String(cause)}`,
      };
    }
  }

  /**
   * DELETE the server-side document, conditional on `ifMatch`. The route
   * requires `If-Match: "rev:<n>"`; a stale rev is 412, and 404 means the
   * document is already gone (treat as done).
   */
  async delete(
    ownerId: string,
    id: string,
    ifMatch: number,
  ): Promise<DeleteResult> {
    try {
      return await this.withTimeout(async (signal) => {
        const response = await this.fetchImpl(
          this.documentUrlFor(ownerId, id),
          {
            method: "DELETE",
            headers: { "If-Match": `"rev:${ifMatch}"` },
            signal,
          },
        );
        if (response.status === 401 || response.status === 403) {
          return {
            ok: false,
            reason: "unauthenticated",
            message: "Sign in required",
          };
        }
        if (response.status === 429) {
          return {
            ok: false,
            reason: "rate_limited",
            message: "Rate limited",
          };
        }
        if (response.status === 404) {
          return { ok: true, deleted: false };
        }
        if (response.status === 412) {
          return {
            ok: false,
            reason: "conflict",
            serverRev: revFromEtag(response.headers.get("ETag")) ?? undefined,
            message: "Document was updated elsewhere",
          };
        }
        if (!response.ok) {
          return {
            ok: false,
            reason: "error",
            status: response.status,
            message: `Request failed (${response.status})`,
          };
        }
        return { ok: true, deleted: response.status === 204 };
      });
    } catch (cause) {
      return {
        ok: false,
        reason: "error",
        status: 0,
        message: `Request failed: ${String(cause)}`,
      };
    }
  }
}
