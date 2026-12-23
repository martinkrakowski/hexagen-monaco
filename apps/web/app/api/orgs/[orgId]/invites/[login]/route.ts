import { NextRequest, NextResponse } from "next/server";
import { guardMutation } from "../../../../../lib/request-guards";
import { getPlatformStore } from "../../../../../../lib/platform";
import {
  ORG_MUTATION_GUARD,
  requireTenant,
} from "../../../../../../lib/platform/require-owner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Same shape the invite route accepts: a handle that could never exist is malformed. */
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

/**
 * Cancel a pending invitation. Owner only.
 *
 * An unknown handle, an invitation already cancelled and one that was
 * accepted all answer the same 204: the caller learns nothing beyond what the
 * roster already shows, and a repeat of the call is harmless. Only a pending
 * row is removed; the removal is audited as `org.invite.cancel`.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ orgId: string; login: string }> },
) {
  const { orgId, login } = await params;
  const tenant = await requireTenant(request, orgId);
  if (!tenant.ok) return tenant.response;
  if (tenant.access !== "owner") {
    return NextResponse.json(
      {
        error: "forbidden",
        message: "Cancelling an invitation requires the org owner role.",
        statusCode: 403,
      },
      { status: 403 },
    );
  }

  const gate = guardMutation(request, ORG_MUTATION_GUARD);
  if (gate) return gate;

  const handle = login.trim();
  if (!GITHUB_LOGIN.test(handle)) {
    return NextResponse.json(
      {
        error: "validation",
        message: "login must be a valid GitHub username.",
        statusCode: 400,
      },
      { status: 400 },
    );
  }

  await getPlatformStore().orgs.cancelInvite(orgId, handle, {
    actorId: tenant.userId,
  });
  return new NextResponse(null, { status: 204 });
}
