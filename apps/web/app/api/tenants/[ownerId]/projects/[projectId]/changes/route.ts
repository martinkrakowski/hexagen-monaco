import { NextRequest } from "next/server";
import { handleArchitecturePropose } from "../../../../../../lib/architecture-change-route-handlers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ ownerId: string; projectId: string }> },
) {
  const { ownerId, projectId } = await params;
  return handleArchitecturePropose(request, ownerId, projectId);
}
