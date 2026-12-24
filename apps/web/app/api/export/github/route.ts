import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import {
  ExportError,
  InitiateExportUseCase,
} from "@hexagen/project-generation";
import { getGenerateProject } from "@/lib/wire.server";
import { wizardToManifest } from "@hexagen/wizard-orchestration";
import { readAddOnAnswers } from "@/lib/add-on-answers";
import { canPublishWith, PUBLISH_ACCESS_REQUIRED } from "@/lib/github-scopes";
import type { Manifest } from "@hexagen/sync";
import { guardBrownfieldProject } from "../../../../lib/platform/brownfield-guard";
import { readGenerationBody } from "@/lib/generation-body";
import { describeInvalidTarget } from "@hexagen/external-integration";
import { admitBuild, runCountedBuild } from "../../../../lib/build-quota";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface GitHubExportRequest {
  projectId: string;
  repoName: string;
  isPrivate: boolean;
  owner?: string;
  commitMessage?: string;
  manifest?: Manifest;
  wizardData?: Record<string, unknown>;
}

export async function POST(request: NextRequest) {
  try {
    const read = await readGenerationBody<GitHubExportRequest>(request);
    if (!read.ok) return read.response;
    const body = read.body;

    // BW-D7: a resolved brownfield workbook never reaches this route. Same
    // policy as /api/push/github: callers already send ids of projects that
    // may be IndexedDB-only or shared, so this only ADDS a refusal.
    const brownfield = await guardBrownfieldProject(
      request,
      body.projectId,
      "refuse-brownfield-only",
    );
    if (brownfield) return brownfield;

    const admitted = await admitBuild(request);
    if (!admitted.ok) return admitted.response;

    const token = await getToken({
      req: request,
      secret: process.env.NEXTAUTH_SECRET,
    });

    const accessToken = token?.accessToken ?? null;
    const tokenOwner = token?.login ?? "";
    const owner = body.owner ?? tokenOwner;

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

    if (!owner) {
      return NextResponse.json(
        { error: "Missing GitHub repository owner" },
        { status: 400 },
      );
    }

    // Before the count: the exporter only looks once the project is built.
    const problem = describeInvalidTarget({ owner, repo: body.repoName });
    if (problem) {
      return NextResponse.json({ error: problem }, { status: 400 });
    }

    const manifest =
      body.manifest ??
      (body.wizardData
        ? wizardToManifest(
            body.wizardData as unknown as Parameters<
              typeof wizardToManifest
            >[0],
          )
        : null);

    if (!manifest) {
      return NextResponse.json(
        { error: "Missing manifest or wizardData in request body" },
        { status: 400 },
      );
    }

    const addOnsAnswers = readAddOnAnswers(body.wizardData);
    if (addOnsAnswers === null) {
      return NextResponse.json(
        { error: "Invalid addOnsAnswers payload" },
        { status: 400 },
      );
    }

    const useCase = new InitiateExportUseCase(getGenerateProject);
    const run = await runCountedBuild(admitted.userId, "export", "github", () =>
      useCase.initiateExport({
        target: "github",
        workspaceRef: {
          projectId: body.projectId,
          manifest,
        },
        addOnsAnswers,
        repoConfig: {
          token: accessToken,
          owner,
          repoName: body.repoName,
          isPrivate: body.isPrivate,
          // A request that names an owner is a republish into a linked
          // repository, which must never create one.
          existingRepository: body.owner != null,
          // Defensive: ignore non-string commitMessage from untrusted bodies so a
          // malformed payload can't reach `.trim()` in the exporter.
          commitMessage:
            typeof body.commitMessage === "string"
              ? body.commitMessage
              : undefined,
        },
      }),
    );
    if (!run.ok) return run.response;
    const { result } = run;

    if (!result.success) {
      const message = result.error.message;
      // Typed mapping first: the reactive createTree-404 remap (tree contained
      // `.github/workflows/*` files, token lacks the `workflow` scope) arrives
      // as ExportError.code through the export port — preferred over matching
      // on message text. 403, not 401: the session is valid; only the scope is
      // missing, so the client offers "Reconnect GitHub", not a re-login.
      // (The remapped message deliberately contains no parenthesized status
      // codes, so the regex below cannot misfire on it.)
      if (
        result.error instanceof ExportError &&
        result.error.code === "workflow-scope-missing"
      ) {
        return NextResponse.json(
          { error: message, code: "workflow_scope_required" },
          { status: 403 },
        );
      }
      if (result.error instanceof ExportError) {
        if (
          result.error.code === "invalid-target" ||
          result.error.code === "manifest-invalid"
        ) {
          return NextResponse.json({ error: message }, { status: 400 });
        }
        if (result.error.code === "repository-not-found") {
          return NextResponse.json({ error: message }, { status: 404 });
        }
      }
      // Map a downstream GitHub auth failure (revoked/expired token → 401/403)
      // to reauth_required so the UI prompts a re-login, mirroring
      // /api/push/github. The "(401)"/"(403)" shape is emitted by
      // GitHubGitDataClient/GitHubExporterAdapter error messages.
      if (/\((401|403)\)/.test(message)) {
        return NextResponse.json(
          { error: message, code: "reauth_required" },
          { status: 401 },
        );
      }
      return NextResponse.json({ error: message }, { status: 500 });
    }

    if ("destinationUrl" in result.value) {
      const destinationUrl = result.value.destinationUrl;
      // Return githubLink details so client can persist on SavedProject (client IDB only).
      // lastCommitSha is null post-initial-publish (updated by subsequent /api/push/github).
      // branch is the branch the exporter ACTUALLY committed to (the default
      // branch of a new repo, a new branch in an existing one); editor push
      // commits back to it, so it must not be hardcoded — falling back to "main"
      // only if the exporter didn't report it.
      const branch = result.value.defaultBranch ?? "main";
      const githubLink = {
        owner,
        repo: body.repoName,
        branch,
        defaultBranch: branch,
        lastCommitSha: null as string | null,
        htmlUrl: destinationUrl,
      };
      const responseBody: Record<string, unknown> = {
        success: true,
        destinationUrl,
        githubLink,
      };
      // Surface add-on materialization notices, only when present: warnings →
      // UI; errors are also explained in the repo's HEXAGEN-ADDON-NOTICES.md.
      if (result.value.warnings?.length)
        responseBody.warnings = result.value.warnings;
      if (result.value.errors?.length)
        responseBody.errors = result.value.errors;
      return NextResponse.json(responseBody);
    }

    return NextResponse.json(
      { error: "Unexpected export result shape" },
      { status: 500 },
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : "Internal server error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
