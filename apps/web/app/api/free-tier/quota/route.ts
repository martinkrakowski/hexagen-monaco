import { NextResponse, type NextRequest } from "next/server";
import {
  resolveQuotaUser,
  signInRefusal,
  unavailableRefusal,
} from "../../../../lib/enforce-quota";
import { getQuotaStore, userSubject } from "../../../../lib/quota-store";

// Reads SQLite (better-sqlite3) — must run on the Node runtime, not edge.
export const runtime = "nodejs";
// Per-account — never statically optimize or cache it.
export const dynamic = "force-dynamic";

/**
 * GET /api/free-tier/quota
 *
 * The signed-in account's own remaining limits for today, so the badge/modal can
 * show "N generations left" + a reset time. Read-only — it peeks, never
 * consumes. The total for all accounts is never part of the answer. A 503 when
 * the counter cannot be read, so the UI shows no number rather than a wrong one.
 */
export async function GET(request: NextRequest) {
  const userId = await resolveQuotaUser(request);
  if (!userId) return signInRefusal().response;

  try {
    return NextResponse.json(getQuotaStore().snapshot(userSubject(userId)), {
      headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
    });
  } catch (error) {
    return unavailableRefusal(error, "chat").response;
  }
}
