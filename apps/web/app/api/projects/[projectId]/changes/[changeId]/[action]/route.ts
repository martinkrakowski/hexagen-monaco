import { NextRequest } from "next/server";
import { handleArchitectureDecision } from "../../../../../../lib/architecture-change-route-handlers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  request: NextRequest,
  {
    params,
  }: {
    params: Promise<{ projectId: string; changeId: string; action: string }>;
  },
) {
  const { projectId, changeId, action } = await params;
  return handleArchitectureDecision(request, null, projectId, changeId, action);
}
