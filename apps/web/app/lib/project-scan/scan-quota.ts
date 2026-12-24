import type { NextRequest, NextResponse } from "next/server";
import {
  limitRefusal,
  resolveQuotaUser,
  signInRefusal,
  unavailableRefusal,
} from "../../../lib/enforce-quota";
import {
  getQuotaStore,
  userSubject,
  type QuotaResult,
  type QuotaStore,
} from "../../../lib/quota-store";

/**
 * Daily limit for the brownfield scan entry points (F-10, decision D-U1;
 * ADR-0063 amendment): per signed-in account, with a total for all accounts.
 *
 * **Quota and rate limit are different concerns, and both apply.** Each scan
 * route already calls `guardMutation` (same-origin + per-IP `checkRateLimit`
 * under its own key prefix), which bounds how FAST one caller may scan. This
 * bounds how MUCH may be scanned in a day.
 *
 * **A scan is refused when the counter cannot be read or written.**
 */

/**
 * The scan entry points charge the same kind on purpose. They are ALTERNATIVE
 * ways to start one scan — the UI calls one, never several for a single user
 * action — so one shared budget charges one action exactly once.
 */
const SCAN_KIND = "scan" as const;

const CLI_HINT =
  " You can also install the hexagen CLI and run `hexagen scan` on your own machine.";

export interface ScanQuotaGate {
  /**
   * Cheap pre-flight. Returns a ready refusal when the scan could not be
   * counted now, else `null`.
   *
   * PEEKS — it never counts, so it cannot double-charge against
   * {@link ScanQuotaGate.charge}. Call it before the request body is read so an
   * exhausted caller is turned away before a multi-megabyte upload is buffered.
   */
  precheck(): NextResponse | null;
  /**
   * Count exactly one scan. Call once, immediately before the expensive work and
   * after every cheap validation has passed, so a malformed upload never burns a
   * credit. Returns a refusal if the budget ran out between `precheck` and here,
   * else `null`.
   */
  charge(): NextResponse | null;
}

/**
 * Open the scan quota gate for one request. `store` is injectable for tests;
 * routes pass nothing and get the process-wide store.
 */
export async function openScanQuota(
  request: NextRequest,
  store?: QuotaStore,
): Promise<ScanQuotaGate> {
  const userId = await resolveQuotaUser(request);
  if (!userId) {
    const denied = () => signInRefusal().response;
    return { precheck: denied, charge: denied };
  }
  const subject = userSubject(userId);

  // The outcome of the one permitted `charge()`. `undefined` means "not charged
  // yet"; `null` means "charged, allowed". A second `charge()` replays the first
  // outcome instead of counting again — reaching it twice is a routing bug, and
  // the caller must not pay twice for one scan.
  let charged: NextResponse | null | undefined;

  function run(method: "peek" | "consume"): NextResponse | null {
    let result: QuotaResult;
    try {
      result = (store ?? getQuotaStore())[method](subject, SCAN_KIND);
    } catch (error) {
      return unavailableRefusal(error, SCAN_KIND).response;
    }
    return result.allowed
      ? null
      : limitRefusal(SCAN_KIND, result, CLI_HINT).response;
  }

  return {
    precheck: () => run("peek"),
    charge() {
      if (charged === undefined) charged = run("consume");
      return charged;
    },
  };
}
