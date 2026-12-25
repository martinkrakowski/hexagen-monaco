import { NextResponse, type NextRequest } from "next/server";
import { getToken } from "next-auth/jwt";
import {
  getQuotaStore,
  totalLimit,
  userLimit,
  userSubject,
  type LlmQuotaKind,
  type QuotaKind,
  type QuotaResult,
  type QuotaStore,
} from "./quota-store";
import { logger } from "./structured-logger";

/** A request that may not go on to a model call or a scan. */
export interface QuotaRefusal {
  /** 401 no signed-in account, 429 a limit is reached, 503 no counter. */
  status: 401 | 429 | 503;
  /** User-facing message. */
  message: string;
  /** `Retry-After` for a 429, otherwise empty. */
  headers: Record<string, string>;
  /** Ready-to-return JSON response (already includes `headers`). */
  response: NextResponse;
}

/**
 * When not `ok`, return the ready JSON `response` (JSON routes) or format an
 * error from `status`, `message` and `headers` (the streaming routes).
 */
export type QuotaGate =
  | {
      ok: true;
      /** Give the counted request back (see `QuotaStore.refund`). */
      refund?: (options: { includeTotal: boolean }) => void;
    }
  | ({ ok: false } & QuotaRefusal);

/** The account id from the verified session token, never from the request's
 * body or a plain header. */
export async function resolveQuotaUser(
  request: NextRequest,
): Promise<string | null> {
  const token = await getToken({
    req: request,
    secret: process.env.NEXTAUTH_SECRET,
  }).catch(() => null);
  return token?.sub || null;
}

function refusal(
  status: QuotaRefusal["status"],
  message: string,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): QuotaRefusal {
  return {
    status,
    message,
    headers,
    // `success: false` keeps this body assignable to the JSON generate routes'
    // response type.
    response: NextResponse.json(
      { success: false, error: message, ...body },
      { status, headers },
    ),
  };
}

export function signInRefusal(): QuotaRefusal {
  return refusal(401, "Sign in required");
}

export function unavailableRefusal(
  error: unknown,
  kind: QuotaKind,
): QuotaRefusal {
  logger.error("[quota] ALERT: counter unavailable, request refused", {
    error,
    kind,
  });
  return refusal(
    503,
    "The daily limit can't be checked right now, so this request was not run. Please try again later.",
  );
}

const NOUNS: Record<QuotaKind, string> = {
  generation: "generations",
  chat: "chat messages",
  scan: "project scans",
  bootstrap: "bootstraps",
  project: "project generations",
  export: "project exports",
};

/**
 * The 429 for a reached limit. `kind` in the body is what a client uses to tell
 * it apart from the per-IP rate-limit 429. The total's numbers are never sent.
 */
export function limitRefusal(
  kind: QuotaKind,
  result: QuotaResult,
  hint = "",
): QuotaRefusal {
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((result.resetAt - Date.now()) / 1000),
  );
  const own = result.limitedBy !== "total";
  const reached = own
    ? `You've reached the free-tier daily limit of ${result.limit} ${NOUNS[kind]}.`
    : kind === "project" || kind === "export"
      ? `The free service has reached its limit of ${NOUNS[kind]} for today.`
      : "The free service has reached its limit for today.";
  // A build kind set to 0 is closed: tomorrow will not open it.
  const closed =
    (kind === "project" || kind === "export") &&
    (userLimit(kind) === 0 || totalLimit(kind) === 0);
  return refusal(
    429,
    closed
      ? `The free service is not accepting ${NOUNS[kind]} at the moment.${hint}`
      : `${reached} It resets at midnight UTC.${hint}`,
    {
      kind,
      ...(own ? { limit: result.limit, remaining: 0 } : {}),
      resetAt: result.resetAt,
      retryAfterSeconds,
    },
    { "Retry-After": String(retryAfterSeconds) },
  );
}

/**
 * Count one request of `kind` against the signed-in account's daily limit and
 * the total for all accounts. Call it before the model call. BYOK calls are not
 * counted. Refuses when the counter cannot be read or written.
 *
 * `store` is injectable for tests.
 */
export async function enforceDailyQuota(
  request: NextRequest,
  // Narrowed from QuotaKind: scans go through `openScanQuota`.
  kind: LlmQuotaKind,
  store?: QuotaStore,
): Promise<QuotaGate> {
  const userId = await resolveQuotaUser(request);
  if (!userId) return { ok: false, ...signInRefusal() };

  let result: QuotaResult;
  let counter: QuotaStore;
  const now = Date.now();
  try {
    counter = store ?? getQuotaStore();
    result = counter.consume(userSubject(userId), kind, now);
  } catch (error) {
    return { ok: false, ...unavailableRefusal(error, kind) };
  }

  if (result.allowed) {
    return {
      ok: true,
      refund: (options) => {
        try {
          counter.refund(userSubject(userId), kind, options, now);
        } catch (error) {
          // The request stays counted.
          logger.error("[quota] refund failed", { error, kind });
        }
      },
    };
  }
  return { ok: false, ...limitRefusal(kind, result) };
}
