import { NextResponse, type NextRequest } from "next/server";
import { ExportError } from "@hexagen/project-generation";
import { limitRefusal, resolveQuotaUser, signInRefusal } from "./enforce-quota";
import {
  getQuotaStore,
  nextUtcMidnight,
  totalLimit,
  userLimit,
  userSubject,
  type BuildQuotaKind,
} from "./quota-store";
import { checkRateLimit } from "./rate-limiter";
import { logger } from "./structured-logger";

/*
 * The limits of the routes that build a whole project on the server
 * (ADR-0063, amendment): `admitBuild`, then the route's own checks, then
 * `runCountedBuild`, so that a refused request does not use up the day.
 */

/** Builds one account may ask for per minute, over all these routes. */
export const MAX_BUILDS_PER_MINUTE = 10;

/** The GitHub exporter raises these only before its first write. */
const NOTHING_WRITTEN = new Set([
  "manifest-invalid",
  "invalid-target",
  "repository-not-found",
]);

type Refused = { ok: false; response: NextResponse };

/** Sign-in, then the limit per minute of that account. */
export async function admitBuild(
  request: NextRequest,
): Promise<{ ok: true; userId: string } | Refused> {
  const userId = await resolveQuotaUser(request);
  if (!userId) return { ok: false, response: signInRefusal().response };

  const rate = checkRateLimit(
    request,
    MAX_BUILDS_PER_MINUTE,
    60_000,
    userId,
    "build-project",
  );
  if (rate.allowed) return { ok: true, userId };
  const seconds = Math.max(1, Math.ceil((rate.retryAfter ?? 60_000) / 1000));
  return {
    ok: false,
    response: NextResponse.json(
      {
        success: false,
        error: "Too many requests. Please try again in a minute.",
      },
      { status: 429, headers: { "Retry-After": String(seconds) } },
    ),
  };
}

/**
 * Count one build against the day, run it, and give the unit back when it
 * failed: always for files, for GitHub only when nothing can have been written.
 * A counter that cannot be used lets the build run: it costs no metered money,
 * and export is how people take their work out.
 */
export async function runCountedBuild<
  T extends { success: true } | { success: false; error: Error },
>(
  userId: string,
  kind: BuildQuotaKind,
  target: "files" | "github",
  build: () => Promise<T>,
): Promise<{ ok: true; result: T } | Refused> {
  const now = Date.now();
  // A limit of 0 closes the kind, with or without a working counter.
  const own = userLimit(kind);
  if (own === 0 || totalLimit(kind) === 0) {
    const { response } = limitRefusal(kind, {
      allowed: false,
      limitedBy: own === 0 ? "user" : "total",
      used: 0,
      limit: own,
      remaining: 0,
      resetAt: nextUtcMidnight(now),
    });
    return { ok: false, response };
  }

  let giveBack = () => {};
  try {
    const store = getQuotaStore();
    const counted = store.consume(userSubject(userId), kind, now);
    if (!counted.allowed) {
      return { ok: false, response: limitRefusal(kind, counted).response };
    }
    giveBack = () => {
      try {
        store.refund(userSubject(userId), kind, { includeTotal: true }, now);
      } catch (error) {
        // The build stays counted.
        logger.error("[quota] refund failed", { error, kind });
      }
    };
  } catch (error) {
    logger.error("[quota] ALERT: counter unavailable, request let through", {
      error,
      kind,
    });
  }

  const failed = (error: unknown) => {
    const unwritten =
      error instanceof ExportError && NOTHING_WRITTEN.has(error.code ?? "");
    if (target === "files" || unwritten) giveBack();
  };
  try {
    const result = await build();
    if (!result.success) failed(result.error);
    return { ok: true, result };
  } catch (error) {
    failed(error);
    throw error;
  }
}
