import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import { getRepositoryWriter } from "@/lib/wire.server";
import { canPublishWith, PUBLISH_ACCESS_REQUIRED } from "@/lib/github-scopes";
import { guardBrownfieldProject } from "../../../../lib/platform/brownfield-guard";
import { checkRateLimit } from "../../../../lib/rate-limiter";
import { readGenerationBody } from "@/lib/generation-body";
import {
  MAX_PUSH_REQUEST_BYTES,
  MAX_PUSHES_PER_MINUTE,
  readProjectId,
  readPushFields,
} from "@/lib/push-body";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  try {
    const read = await readGenerationBody<Record<string, unknown>>(
      request,
      MAX_PUSH_REQUEST_BYTES,
    );
    if (!read.ok) return read.response;
    const body = read.body;

    const id = readProjectId(body);
    if (!id.ok) {
      return NextResponse.json({ error: id.error }, { status: 400 });
    }

    // BW-D7: a resolved brownfield workbook never reaches this route. Callers
    // already send ids of projects that may be IndexedDB-only or shared, so
    // this only ADDS a refusal; every other case is today's behaviour.
    const brownfield = await guardBrownfieldProject(
      request,
      id.projectId,
      "refuse-brownfield-only",
    );
    if (brownfield) return brownfield;

    const token = await getToken({
      req: request,
      secret: process.env.NEXTAUTH_SECRET,
    });

    const accessToken = token?.accessToken ?? null;
    if (!accessToken) {
      return NextResponse.json(
        {
          error: "Unauthorized: GitHub session token not found",
          code: "reauth_required",
        },
        { status: 401 },
      );
    }

    if (!canPublishWith(token?.githubScope)) {
      return NextResponse.json(PUBLISH_ACCESS_REQUIRED, { status: 403 });
    }

    const signedInUser = typeof token?.sub === "string" ? token.sub : undefined;
    const rate = checkRateLimit(
      request,
      MAX_PUSHES_PER_MINUTE,
      60_000,
      signedInUser,
      "push-github",
    );
    if (!rate.allowed) {
      return NextResponse.json(
        { error: "Too many requests. Please try again in a minute." },
        {
          status: 429,
          headers: {
            "Retry-After": String(
              Math.max(1, Math.ceil((rate.retryAfter ?? 60_000) / 1000)),
            ),
          },
        },
      );
    }

    const fields = readPushFields(body);
    if (!fields.ok) {
      return NextResponse.json({ error: fields.error }, { status: 400 });
    }
    const { githubLink, files, message } = fields;

    // Write authorization is enforced by GitHub against the session's OAuth
    // token: a token lacking push access to githubLink.owner/repo gets 401/403,
    // which we surface below as `reauth_required`. The SavedProject (and its
    // githubLink) lives only in the client's IDB, so there is no server-side
    // ownership record to additionally check against.
    const commitMessage = message?.trim()
      ? message
      : "Update from HexaGen editor";
    const writer = getRepositoryWriter();
    const result = await writer.commitFiles(
      githubLink,
      files,
      commitMessage,
      accessToken,
    );

    if (!result.success) {
      const err = result.error;
      if (err.code === "auth-failed") {
        return NextResponse.json(
          { error: err.message, code: "reauth_required" },
          { status: 401 },
        );
      }
      // The push includes `.github/workflows/*` files but the token lacks the
      // `workflow` OAuth scope (writer preflight, or the reactive createTree
      // remap when scopes were unknown). 403 + a distinct code — NOT
      // reauth_required: the session is valid, the client should offer
      // "Reconnect GitHub" to grant the scope.
      if (err.code === "workflow-scope-missing") {
        return NextResponse.json(
          { error: err.message, code: "workflow_scope_required" },
          { status: 403 },
        );
      }
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.code === "invalid-target" ? 400 : 500 },
      );
    }

    // Client will use returned sha to update the SavedProject.githubLink.lastCommitSha
    return NextResponse.json({
      success: true,
      commitSha: result.value.commitSha,
      commitUrl: result.value.commitUrl,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Internal server error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
