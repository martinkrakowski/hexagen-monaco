// apps/web/app/api/generate/route.ts
// Endpoint to generate a new project from spec

import { NextRequest, NextResponse } from "next/server";
import { createWebLogger } from "@/lib/wire.shared";
import { getGenerateProject } from "@/lib/wire.server";
import { wizardToManifest } from "@hexagen/wizard-orchestration";
import { ExportError, type ExportConfig } from "@hexagen/project-generation";
import { readAddOnAnswers } from "@/lib/add-on-answers";
import { canPublishWith, PUBLISH_ACCESS_REQUIRED } from "@/lib/github-scopes";
import { getToken } from "next-auth/jwt";
import { guardBrownfieldProject } from "../../../lib/platform/brownfield-guard";
import { readGenerationBody, zipAttachment } from "@/lib/generation-body";
import { describeInvalidTarget } from "@hexagen/external-integration";
import { admitBuild, runCountedBuild } from "../../../lib/build-quota";

interface GenerateRequestBody {
  /** Optional stored-project id; a brownfield workbook is refused (BW-D7). */
  projectId?: string;
  wizardData?: Record<string, unknown>;
  manifest?: Record<string, unknown>;
  destination?: "archive" | "github";
  outputFormat?: "json" | "zip";
  githubConfig?: {
    repoName: string;
    isPrivate: boolean;
    owner?: string;
  };
}

export async function POST(request: NextRequest) {
  try {
    const read = await readGenerationBody<GenerateRequestBody>(request);
    if (!read.ok) return read.response;
    const body = read.body;
    const { wizardData, manifest, outputFormat = "json", githubConfig } = body;

    // BW-D7: a stored brownfield workbook never reaches this route. Without a
    // projectId the greenfield behaviour is unchanged.
    const brownfield = await guardBrownfieldProject(request, body.projectId);
    if (brownfield) return brownfield;

    const admitted = await admitBuild(request);
    if (!admitted.ok) return admitted.response;

    // Use outputFormat to determine what to return
    // outputFormat: "json" returns file map, "zip" returns binary
    const destination = body.destination ?? "archive";

    const finalManifest =
      manifest ||
      (wizardData
        ? wizardToManifest(
            wizardData as unknown as Parameters<typeof wizardToManifest>[0],
          )
        : {
            system: "project",
            bounded_contexts: [],
          });

    const exportConfig: ExportConfig = {
      destination,
    };

    if (destination === "github") {
      if (!githubConfig) {
        return NextResponse.json(
          { error: "Missing GitHub configuration" },
          { status: 400 },
        );
      }

      const token = await getToken({
        req: request,
        secret: process.env.NEXTAUTH_SECRET,
      });

      // token.accessToken and token.login are typed via next-auth.d.ts augmentation.
      const accessToken = token?.accessToken ?? null;
      const owner = githubConfig.owner ?? token?.login ?? "";

      if (!accessToken) {
        return NextResponse.json(
          { error: "Unauthorized: GitHub session token not found" },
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
      const problem = describeInvalidTarget({
        owner,
        repo: githubConfig.repoName,
      });
      if (problem) {
        return NextResponse.json({ error: problem }, { status: 400 });
      }

      exportConfig.github = {
        token: accessToken,
        owner,
        repoName: githubConfig.repoName,
        isPrivate: githubConfig.isPrivate,
      };
    }

    // Validate the untrusted addOnsAnswers shape (shared with the export
    // routes): a malformed *payload* is a 400, distinct from a valid-but-bad
    // add-on *selection* (which the materializer reports as `errors`, not here).
    const addOnsAnswers = readAddOnAnswers(wizardData);
    if (addOnsAnswers === null) {
      return NextResponse.json(
        { error: "Invalid addOnsAnswers payload" },
        { status: 400 },
      );
    }

    const useCase = getGenerateProject(destination);
    const run = await runCountedBuild(
      admitted.userId,
      destination === "github" || outputFormat === "zip" ? "export" : "project",
      destination === "github" ? "github" : "files",
      () =>
        useCase.execute({
          manifest: finalManifest,
          exportConfig,
          addOnsAnswers,
        }),
    );
    if (!run.ok) return run.response;
    const { result } = run;

    if (!result.success) {
      return NextResponse.json(
        { error: result.error.message },
        {
          status:
            result.error instanceof ExportError &&
            result.error.code === "manifest-invalid"
              ? 400
              : 500,
        },
      );
    }

    const { project, zipBuffer, warnings, errors } = result.value;

    // Telemetry: record add-on materialization issues once per run (deduped).
    // A bad add-on selection surfaces as `errors` here, not as a failed result —
    // the core project still generated, so the response stays 200 with the
    // issues attached (UI surfacing is deferred to a later PR).
    if (warnings?.length || errors?.length) {
      // Bounded summary — counts + a small sample — so a template that overrides
      // many files can't inflate this single log line unboundedly.
      const SAMPLE = 5;
      const summarize = (label: string, xs: string[]): string => {
        const unique = [...new Set(xs)];
        const extra = unique.length - SAMPLE;
        const suffix = extra > 0 ? ` (+${extra} more)` : "";
        return `${label}=${unique.length} ${JSON.stringify(
          unique.slice(0, SAMPLE),
        )}${suffix}`;
      };
      createWebLogger().warn(
        `[api/generate] add-on materialization — ${summarize(
          "warnings",
          warnings ?? [],
        )}; ${summarize("errors", errors ?? [])}`,
      );
    }

    // ZIP output format — return binary response
    if (outputFormat === "zip" && zipBuffer) {
      return new NextResponse(new Uint8Array(zipBuffer), {
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": zipAttachment(
            `${project.name}-${Date.now()}.zip`,
          ),
        },
      });
    }

    // Default: JSON output — return file map
    const filesObj: Record<string, string> = {};
    project.files.forEach((content, path) => {
      filesObj[path] = content;
    });

    const responseBody: Record<string, unknown> = {
      success: true,
      message: "Project generated successfully",
      projectName: project.name,
      fileCount: project.files.size,
      files: filesObj,
    };
    // Only attach when present, so a no-add-on generation is byte-identical to before.
    if (warnings?.length) responseBody.warnings = warnings;
    if (errors?.length) responseBody.errors = errors;

    return NextResponse.json(responseBody);
  } catch (err) {
    const logger = createWebLogger();
    logger.errorWithException(err, "[api/generate] Failed to generate project");
    const message =
      err instanceof Error ? err.message : "Internal server error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
