import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Free-tier daily quota store (PR-6).
 *
 * Backs the daily limits (per account, and one total for all accounts) with
 * SQLite (better-sqlite3) so counts survive container restarts/redeploys — unlike the in-memory per-IP
 * limiter (`lib/rate-limiter.ts`), which stays as the burst/abuse backstop.
 *
 * Each `consume` is one immediate transaction over the account's row and the
 * total's row, so both counts move together or not at all. WAL + a busy timeout
 * keep that true even if a second process ever opens the same file.
 */

/**
 * Every metered kind. "scan" is metered by `openScanQuota`
 * (app/lib/project-scan/scan-quota.ts), "bootstrap" by the bootstrap route
 * through `openBootstrapQuota` (app/lib/project-bootstrap/bootstrap-quota.ts),
 * {@link BuildQuotaKind} by `runCountedBuild` (build-quota.ts) and the others by
 * `enforceDailyQuota` -- see {@link LlmQuotaKind}, which is what stops them
 * being confused.
 */
export type QuotaKind =
  | "generation"
  | "chat"
  | "scan"
  | "bootstrap"
  | BuildQuotaKind;

/** Projects built on the server with no metered model call: files or export. */
export type BuildQuotaKind = "project" | "export";

/**
 * The kinds `enforceDailyQuota` may meter.
 *
 * Deliberately excludes "scan", "bootstrap" and the build kinds. That helper's exhaustion copy is
 * `kind === "chat" ? "chat messages" : "generations"` and it tells the user to
 * add a BYOK key or run a local model -- advice with no meaning for scanning,
 * which has no LLM and no BYOK path. Before this type existed, widening
 * QuotaKind silently made `enforceDailyQuota(request, "scan")` type-check, so
 * the compiler would have waved through a 429 telling the user they had run
 * out of GENERATIONS.
 *
 * Scan metering goes through `openScanQuota` in
 * app/lib/project-scan/scan-quota.ts, which is the same gate with scan's copy.
 * Bootstrap metering goes through `openBootstrapQuota`.
 */
export type LlmQuotaKind = Exclude<
  QuotaKind,
  "scan" | "bootstrap" | BuildQuotaKind
>;

/** Limits per account and UTC day (ADR-0063, amendment). */
export const DEFAULT_USER_LIMITS: Record<QuotaKind, number> = {
  generation: 3,
  chat: 30,
  scan: 5,
  bootstrap: 10,
  project: 50,
  export: 10,
};

/** Limits for all accounts together, per UTC day (ADR-0063, amendment). */
export const DEFAULT_TOTAL_LIMITS: Record<QuotaKind, number> = {
  generation: 30,
  chat: 500,
  scan: 50,
  bootstrap: 50,
  project: 1000,
  export: 200,
};

/** A setting that is missing or not a whole number never means "no limit". */
function limitSetting(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : fallback;
}

export function userLimit(kind: QuotaKind): number {
  return limitSetting(
    `QUOTA_USER_${kind.toUpperCase()}`,
    DEFAULT_USER_LIMITS[kind],
  );
}

export function totalLimit(kind: QuotaKind): number {
  return limitSetting(
    `QUOTA_GLOBAL_${kind.toUpperCase()}`,
    DEFAULT_TOTAL_LIMITS[kind],
  );
}

/** The row that counts all accounts together. */
export const TOTAL_SUBJECT = "total";

/** The prefix keeps an account id from ever equalling {@link TOTAL_SUBJECT}. */
export function userSubject(userId: string): string {
  return `user:${userId}`;
}

/**
 * Every kind, derived from {@link DEFAULT_USER_LIMITS} rather than re-listed, so
 * a new member of `QuotaKind` cannot be left out of `snapshot()`.
 */
const KINDS: readonly QuotaKind[] = Object.keys(
  DEFAULT_USER_LIMITS,
) as QuotaKind[];

export interface QuotaResult {
  /** For `consume`: whether this request was counted (within the cap). For
   * `peek`: whether the *next* request would be allowed. */
  allowed: boolean;
  /** Which limit refused; absent when allowed. */
  limitedBy?: "user" | "total";
  /** This subject's requests today for this kind (includes the current one when
   * a `consume` was allowed). */
  used: number;
  /** The daily cap for this kind. */
  limit: number;
  /** Requests left today (never negative). */
  remaining: number;
  /** Epoch ms when the window resets (the next UTC midnight). */
  resetAt: number;
}

export interface QuotaStore {
  /** Count one request of `kind` for `subject` and for the total; deny (without
   * counting either) once one of the two limits is reached. `now` is injectable
   * for tests. */
  consume(subject: string, kind: QuotaKind, now?: number): QuotaResult;
  /** Give back one counted request of `subject`, and of the total when no model
   * call was made for it. When model calls were made (`includeTotal: false`)
   * an account gets one request back a day. Of a build kind it gets back at most
   * as many a day as its limit. `now` names the day it was counted on. */
  refund(
    subject: string,
    kind: QuotaKind,
    options: { includeTotal: boolean },
    now?: number,
  ): void;
  /** Current usage for one kind, without counting. */
  peek(subject: string, kind: QuotaKind, now?: number): QuotaResult;
  /** The subject's own usage across every kind — for the quota-status
   * endpoint. The total is not part of it. */
  snapshot(subject: string, now?: number): Record<QuotaKind, QuotaResult>;
  close(): void;
}

/** Most bounded contexts a free account generates at a time (every account). */
export const DEFAULT_CONTEXT_LIMIT = 12;

export function contextLimit(): number {
  return limitSetting("QUOTA_USER_CONTEXTS", DEFAULT_CONTEXT_LIMIT);
}

/** The refusal for too many bounded contexts, or null. */
export function contextLimitMessage(contexts: unknown): string | null {
  const count = Array.isArray(contexts) ? contexts.length : 0;
  const limit = contextLimit();
  if (count <= limit) return null;
  return `A free account can use up to ${limit} bounded contexts at a time. This one has ${count}. Reduce the number of contexts and try again.`;
}

/** Longest optional text a generation request may carry into a prompt. */
const OPTION_MAX_CHARS = {
  additionalContext: 10_000,
  platform: 200,
  deployment: 200,
} as const;

/** The refusal for an over-long option, or null. Check before counting. */
export function longOptionMessage(body: object): string | null {
  for (const [field, max] of Object.entries(OPTION_MAX_CHARS)) {
    const value: unknown = (body as Record<string, unknown>)[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || value.length > max) {
      return `${field} must be text of at most ${max.toLocaleString("en-US")} characters.`;
    }
  }
  return null;
}

/** `YYYY-MM-DD` in UTC — the daily bucket key. */
function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Epoch ms of the next UTC midnight strictly after `now`. */
export function nextUtcMidnight(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

function toResult(
  kind: QuotaKind,
  used: number,
  limitedBy: QuotaResult["limitedBy"],
  now: number,
): QuotaResult {
  const limit = userLimit(kind);
  return {
    allowed: limitedBy === undefined,
    ...(limitedBy ? { limitedBy } : {}),
    used,
    limit,
    remaining: Math.max(0, limit - used),
    resetAt: nextUtcMidnight(now),
  };
}

export function createQuotaStore(dbPath: string): QuotaStore {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS quota_usage (
      session_id TEXT    NOT NULL,
      day        TEXT    NOT NULL,
      kind       TEXT    NOT NULL,
      count      INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (session_id, day, kind)
    )
  `);

  const selectStmt = db.prepare(
    "SELECT count FROM quota_usage WHERE session_id = ? AND day = ? AND kind = ?",
  );
  const incrementStmt = db.prepare(
    `INSERT INTO quota_usage (session_id, day, kind, count) VALUES (?, ?, ?, 1)
       ON CONFLICT(session_id, day, kind) DO UPDATE SET count = count + 1`,
  );
  const decrementStmt = db.prepare(
    `UPDATE quota_usage SET count = count - 1
       WHERE session_id = ? AND day = ? AND kind = ? AND count > 0`,
  );
  const markRefundStmt = db.prepare(
    `INSERT INTO quota_usage (session_id, day, kind, count)
       VALUES (?, ?, 'over-limit-refund', 1)
       ON CONFLICT(session_id, day, kind) DO NOTHING`,
  );
  const pruneStmt = db.prepare("DELETE FROM quota_usage WHERE day < ?");

  // Drop stale buckets the first time any read or write sees a new day — bounds
  // table growth (incl. read-only status traffic) without a DELETE per request.
  let lastPrunedDay = "";
  function pruneIfNewDay(day: string): void {
    if (day !== lastPrunedDay) {
      pruneStmt.run(day);
      lastPrunedDay = day;
    }
  }

  function currentCount(
    sessionId: string,
    day: string,
    kind: QuotaKind | `given-back:${BuildQuotaKind}`,
  ): number {
    const row = selectStmt.get(sessionId, day, kind) as
      | { count: number }
      | undefined;
    return row?.count ?? 0;
  }

  function refusal(
    used: number,
    day: string,
    kind: QuotaKind,
  ): QuotaResult["limitedBy"] {
    if (used >= userLimit(kind)) return "user";
    if (currentCount(TOTAL_SUBJECT, day, kind) >= totalLimit(kind)) {
      return "total";
    }
    return undefined;
  }

  const consumeTxn = db.transaction(
    (subject: string, day: string, kind: QuotaKind) => {
      const current = currentCount(subject, day, kind);
      const limitedBy = refusal(current, day, kind);
      if (limitedBy) return { limitedBy, used: current };
      incrementStmt.run(subject, day, kind);
      incrementStmt.run(TOTAL_SUBJECT, day, kind);
      return { limitedBy, used: current + 1 };
    },
  );

  const refundTxn = db.transaction(
    (subject: string, day: string, kind: QuotaKind, includeTotal: boolean) => {
      if (!includeTotal && markRefundStmt.run(subject, day).changes === 0) {
        return;
      }
      if (kind === "project" || kind === "export") {
        const givenBack = `given-back:${kind}` as const;
        if (currentCount(subject, day, givenBack) >= userLimit(kind)) return;
        incrementStmt.run(subject, day, givenBack);
      }
      decrementStmt.run(subject, day, kind);
      if (includeTotal) decrementStmt.run(TOTAL_SUBJECT, day, kind);
    },
  );

  return {
    refund(subject, kind, { includeTotal }, now = Date.now()) {
      refundTxn.immediate(subject, utcDay(now), kind, includeTotal);
    },
    consume(subject, kind, now = Date.now()) {
      const day = utcDay(now);
      pruneIfNewDay(day);
      // Immediate: take the write lock before the counts are read.
      const { limitedBy, used } = consumeTxn.immediate(subject, day, kind);
      return toResult(kind, used, limitedBy, now);
    },
    peek(subject, kind, now = Date.now()) {
      const day = utcDay(now);
      pruneIfNewDay(day);
      const used = currentCount(subject, day, kind);
      return toResult(kind, used, refusal(used, day, kind), now);
    },
    snapshot(subject, now = Date.now()) {
      const day = utcDay(now);
      pruneIfNewDay(day);
      const out = {} as Record<QuotaKind, QuotaResult>;
      for (const kind of KINDS) {
        const used = currentCount(subject, day, kind);
        const limitedBy = used >= userLimit(kind) ? "user" : undefined;
        out[kind] = toResult(kind, used, limitedBy, now);
      }
      return out;
    },
    close() {
      db.close();
    },
  };
}

/** Where the durable DB lives: `QUOTA_DB_PATH` (the prod volume mount), else
 * `/data` in prod and in-memory elsewhere so dev/test leave no file behind. An
 * empty setting counts as unset: SQLite would open a temporary database. */
export function quotaDbPath(): string {
  return (
    process.env.QUOTA_DB_PATH?.trim() ||
    (process.env.NODE_ENV === "production" ? "/data/quota.db" : ":memory:")
  );
}

let singleton: QuotaStore | null = null;

/** Process-wide store bound to the configured path. Routes use this; tests call
 * `createQuotaStore(":memory:")` directly for isolation. */
export function getQuotaStore(): QuotaStore {
  if (!singleton) singleton = createQuotaStore(quotaDbPath());
  return singleton;
}
