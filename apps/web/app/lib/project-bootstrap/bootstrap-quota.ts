import { NextResponse, type NextRequest } from "next/server";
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
} from "../../../lib/quota-store";

/**
 * Daily limit for project bootstrap (ADR-0063 amendment): per signed-in
 * account, with a total for all accounts. It bounds how MUCH may be created in
 * a day; the route's `guardMutation` bounds how fast.
 *
 * **A bootstrap is refused when the counter cannot be read or written.**
 */
const KIND = "bootstrap" as const;

export interface BootstrapQuotaGate {
  /** A refusal when the request could not be counted now. Never counts. */
  precheck(): NextResponse | null;
  /** Count one bootstrap. Call once, immediately before the child starts. */
  charge(): NextResponse | null;
}

function unavailable(error: unknown): NextResponse {
  const { status, message } = unavailableRefusal(error, KIND);
  return NextResponse.json(
    { success: false, error: message, reason: "quota-unavailable" },
    { status },
  );
}

export async function openBootstrapQuota(
  request: NextRequest,
): Promise<BootstrapQuotaGate> {
  const userId = await resolveQuotaUser(request);
  if (!userId) {
    const denied = () => signInRefusal().response;
    return { precheck: denied, charge: denied };
  }
  const subject = userSubject(userId);

  function run(method: "peek" | "consume"): NextResponse | null {
    let result: QuotaResult;
    try {
      result = getQuotaStore()[method](subject, KIND);
    } catch (error) {
      return unavailable(error);
    }
    return result.allowed ? null : limitRefusal(KIND, result).response;
  }

  return {
    precheck: () => run("peek"),
    charge: () => run("consume"),
  };
}
