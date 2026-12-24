import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { guardMutation } from "@/lib/request-guards";
import {
  openScanQuota,
  type ScanQuotaGate,
} from "@/lib/project-scan/scan-quota";
import { LocalScanRunner } from "@/lib/project-scan/local-scan-runner.adapter";
import { MAX_PROJECT_NAME_CHARS } from "@/lib/project-scan/limits";
import type {
  ScanFailure,
  ScanProgressEvent,
} from "@/lib/project-scan/scan-runner.port";
import {
  isGitHubScanEnabled,
  parseRepoReference,
  preflightRepository,
  type RepoReference,
  type RepoReferenceRejection,
} from "@/lib/project-scan/clone";
import * as slots from "@/lib/project-scan/scan-slots";
import { logger } from "../../../../../lib/structured-logger";

/**
 * POST /api/projects/scan/github — Tier B brownfield entry (F-09, packet
 * BF-5.2).
 *
 * Takes a PUBLIC GitHub repository reference, shallow-clones it into a
 * throwaway directory, runs `hexagen scan` over it, streams NDJSON progress,
 * and deletes everything.
 *
 * This is the most exposed surface in the brownfield arc: one anonymous request
 * makes the server fetch network content and run a subprocess. The bounding
 * lives in `app/lib/project-scan/clone.ts` — read its module doc before
 * changing anything here. What this file owns:
 *
 * - the kill switch (`BROWNFIELD_GITHUB_SCAN`, default OFF) as the FIRST
 *   statement, so an unconfigured deployment has no route at all;
 * - the gate order — kill switch, then same-origin + per-IP rate limit, then
 *   the daily scan quota and a look for a free scan slot, then validation,
 *   then the preflight, and only then the slot, the charge and the clone;
 * - the error surface: every failure is one of the F-35 codes, and the client
 *   never sees git's stderr, a filesystem path, or a hostname.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/**
 * Clone budget (60s) + scan budget (45s) + headroom for cleanup and the final
 * frame. Deliberately larger than the sibling zip route's 60s because this
 * route does two bounded subprocess-length things, not one.
 */
export const maxDuration = 120;

/**
 * The tightest budget of the three scan routes. A clone is the only entry point
 * that costs OUTBOUND bandwidth as well as CPU and disk, so a flood here is
 * more expensive to the host than a flood of uploads.
 */
const GITHUB_SCAN_MUTATION_GUARD = {
  maxRequests: 3,
  windowMs: 60_000,
  keyPrefix: "project-scan-github",
} as const;

const NDJSON_CONTENT_TYPE = "application/x-ndjson";

/* ------------------------------------------------------------------ */
/* Error surface (F-35)                                                */
/* ------------------------------------------------------------------ */

/**
 * The F-35 codes this route can emit. No other string may appear in a `code`
 * field, and the route never writes a failure sentence of its own.
 */
type ScanErrorCode = ScanFailure["code"] | "quota_exhausted";

/**
 * One code -> one message. This is the route's local stand-in for F-35's
 * shared renderer, which does not exist as a module yet; it is keyed ONLY by
 * code (never by call site) precisely so extracting it later is mechanical.
 *
 * Every message is deliberately free of any server-side detail: no path, no
 * hostname, no git output, no token. Specificity for the user comes from the
 * machine-readable `reason` field, not from prose assembled at the failure
 * site.
 */
const ERROR_MESSAGES: Readonly<Record<ScanErrorCode, string>> = {
  clone_failed: "The repository could not be cloned.",
  repo_too_large: "That repository is too large to scan here.",
  quota_exhausted: "The free-tier scan limit for today has been reached.",
  scan_could_not_run: "The scan could not run on that repository.",
  timeout: "The scan exceeded its time budget and was stopped.",
};

/** HTTP status for a failure that happens BEFORE the stream opens. */
const ERROR_STATUS: Readonly<Record<ScanErrorCode, number>> = {
  clone_failed: 400,
  repo_too_large: 413,
  quota_exhausted: 429,
  scan_could_not_run: 500,
  timeout: 504,
};

interface ErrorFrame {
  type: "error";
  code: ScanErrorCode;
  message: string;
  /** Machine-readable discriminator. Data, not prose. */
  reason?: string;
  runId: string;
}

function errorFrame(
  code: ScanErrorCode,
  runId: string,
  reason?: string,
): ErrorFrame {
  return {
    type: "error",
    code,
    message: ERROR_MESSAGES[code],
    ...(reason === undefined ? {} : { reason }),
    runId,
  };
}

/** A single-frame NDJSON response, for failures that precede the stream. */
function ndjsonError(
  code: ScanErrorCode,
  runId: string,
  options: { reason?: string; status?: number; headers?: HeadersInit } = {},
): NextResponse {
  return new NextResponse(
    `${JSON.stringify(errorFrame(code, runId, options.reason))}\n`,
    {
      status: options.status ?? ERROR_STATUS[code],
      headers: { "Content-Type": NDJSON_CONTENT_TYPE, ...options.headers },
    },
  );
}

/** Not `quotaDenial`: a busy server is not a reached daily limit. */
function scanBusy(runId: string): NextResponse {
  const frame = errorFrame("scan_could_not_run", runId, "busy");
  const message = slots.SCAN_BUSY_MESSAGE;
  const retryAfter = String(slots.SCAN_BUSY_RETRY_SECONDS);
  return new NextResponse(`${JSON.stringify({ ...frame, message })}\n`, {
    status: 429,
    headers: { "Content-Type": NDJSON_CONTENT_TYPE, "Retry-After": retryAfter },
  });
}

/* ------------------------------------------------------------------ */
/* Route                                                               */
/* ------------------------------------------------------------------ */

export async function POST(request: NextRequest) {
  // Kill switch FIRST, before the rate limiter, the session cookie, or any
  // parsing. Read at call time from the live environment so it cannot be
  // snapshotted at module load and go stale (BF-6.3's idiom).
  //
  // 404, not 403: when the feature is off this endpoint does not exist, and a
  // probe learns nothing about whether it might be switched on elsewhere.
  if (!isGitHubScanEnabled(process.env)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  // Same-origin + per-IP rate limit. Shared platform guard, identical to the
  // two sibling scan routes — its 403/429 bodies are the platform's, not this
  // route's invented prose, which is why they are passed through unchanged.
  const gate = guardMutation(request, GITHUB_SCAN_MUTATION_GUARD);
  if (gate) return gate;

  const quota = await openScanQuota(request);
  const runId = randomUUID();
  return handleGithubScan(request, quota, runId);
}

async function handleGithubScan(
  request: NextRequest,
  quota: ScanQuotaGate,
  runId: string,
): Promise<NextResponse> {
  // Peek, not consume. Turns an exhausted caller away before any outbound
  // request is made on their behalf.
  const exhausted = quota.precheck();
  if (exhausted) return await quotaDenial(exhausted, runId);
  if (!slots.scanSlotAvailable()) return scanBusy(runId);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return ndjsonError("clone_failed", runId, { reason: "invalid-body" });
  }
  if (typeof body !== "object" || body === null) {
    return ndjsonError("clone_failed", runId, { reason: "invalid-body" });
  }
  const fields = body as Record<string, unknown>;

  const nameField = fields.name;
  const projectName = typeof nameField === "string" ? nameField.trim() : "";
  if (projectName.length === 0 || projectName.length > MAX_PROJECT_NAME_CHARS) {
    return ndjsonError("clone_failed", runId, { reason: "invalid-name" });
  }

  // The single trust boundary for the repository reference. Nothing downstream
  // touches `fields.repoUrl` again.
  const parsed = parseRepoReference(fields.repoUrl, fields.ref);
  if (!parsed.ok) {
    logger.warn("[scan/github] rejected repository reference", {
      runId,
      reason: parsed.reason,
    });
    return ndjsonError("clone_failed", runId, {
      reason: rejectionReason(parsed.reason),
    });
  }
  const reference = parsed.reference;

  // Preflight BEFORE the charge: an oversized or unreachable repository must
  // not burn one of the caller's daily scans. It costs one anonymous GET to
  // api.github.com, and the per-IP limiter above bounds how often that can be
  // provoked.
  const preflight = await preflightRepository(reference);
  if (!preflight.ok) {
    logger.warn("[scan/github] preflight refused", {
      runId,
      code: preflight.code,
      // `detail` is log-only and never reaches the response body.
      detail: preflight.detail,
    });
    return ndjsonError(preflight.code, runId, { reason: "preflight" });
  }

  const release = slots.acquireScanSlot();
  if (!release) return scanBusy(runId);

  // Point of no return: below this line the server clones and executes. One
  // request, one charge; `charge()` memoizes so this cannot double-count.
  const denied = quota.charge();
  if (denied) {
    release();
    return await quotaDenial(denied, runId);
  }

  const resolved: RepoReference =
    reference.ref === null && preflight.defaultBranch !== null
      ? { ...reference, ref: preflight.defaultBranch }
      : reference;

  const input = { request, reference: resolved, projectName, runId, release };
  return streamScan(input);
}

/**
 * Re-shape the quota gate's ready-made refusal into this route's NDJSON channel.
 *
 * The gate owns the copy (it names the real limit and the reset time), so the
 * message is REUSED rather than rewritten — the route adds the `quota_exhausted`
 * code and the NDJSON framing, and nothing else. Status, `Retry-After` and the
 * other headers are carried across verbatim.
 */
async function quotaDenial(
  denial: NextResponse,
  runId: string,
): Promise<NextResponse> {
  let message = ERROR_MESSAGES.quota_exhausted;
  try {
    const parsed: unknown = await denial.clone().json();
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as { error?: unknown }).error === "string"
    ) {
      message = (parsed as { error: string }).error;
    }
  } catch {
    // Fall back to the taxonomy message.
  }
  const headers = new Headers(denial.headers);
  headers.set("Content-Type", NDJSON_CONTENT_TYPE);
  const frame: ErrorFrame = {
    type: "error",
    // Only a reached limit is `quota_exhausted`; the gate's other refusals
    // mean the scan could not run.
    code: denial.status === 429 ? "quota_exhausted" : "scan_could_not_run",
    message,
    runId,
  };
  return new NextResponse(`${JSON.stringify(frame)}\n`, {
    status: denial.status,
    headers,
  });
}

/** Rejection reason -> a stable, machine-readable wire token. */
function rejectionReason(reason: RepoReferenceRejection): string {
  return `reference-${reason}`;
}

/* ------------------------------------------------------------------ */
/* Streaming                                                           */
/* ------------------------------------------------------------------ */

interface StreamInput {
  request: NextRequest;
  reference: RepoReference;
  projectName: string;
  runId: string;
  /** Frees the scan slot; called when the work has ended. */
  release: () => void;
}

function streamScan(input: StreamInput): NextResponse {
  const encoder = new TextEncoder();
  const abort = new AbortController();

  // Client disconnect. Next.js aborts `request.signal` when the connection
  // drops on the Node runtime; the clone listens to it and dies with its whole
  // process group. NOTE the honest limit: if a deployment does NOT propagate
  // that abort, cleanup still happens, but only when the clone's own wall-clock
  // timer fires — the `finally` below is what guarantees the directory is
  // removed, not the disconnect handler.
  const onRequestAbort = () => abort.abort();
  if (input.request.signal.aborted) {
    abort.abort();
  } else {
    input.request.signal.addEventListener("abort", onRequestAbort, {
      once: true,
    });
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (frame: object) => {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(
              `${JSON.stringify({ ...frame, runId: input.runId })}\n`,
            ),
          );
        } catch {
          // The consumer went away mid-write. Stop emitting, keep unwinding —
          // an enqueue failure must never skip the cleanup below.
          closed = true;
        }
      };

      const progressFrame = (event: ScanProgressEvent) => {
        const stage = event.type === "chunk" || event.stage === "clone" ? 0 : 1;
        if (event.type === "chunk") {
          // Real byte counts or none. `receivedBytes` is git's own figure and
          // is omitted when git printed none; nothing is ever derived from a
          // percentage.
          send({
            type: "chunk",
            stage,
            data: event.line,
            ...(event.receivedBytes === null
              ? {}
              : { receivedBytes: event.receivedBytes }),
          });
        } else if (event.type === "stage-complete") {
          send({
            type: "stage-complete",
            stage,
            durationMs: event.durationMs,
          });
        } else if (event.stage === "clone") {
          send({
            type: "stage-start",
            stage,
            label: "Clone",
            repo: `${input.reference.owner}/${input.reference.repo}`,
            ref: input.reference.ref,
          });
        } else {
          send({ type: "stage-start", stage, label: "Scan" });
        }
      };

      // Every path out of this block ends in a frame or a cancelled consumer,
      // never a 200 with a truncated body. The runner removes the clone folder.
      try {
        const outcome = await LocalScanRunner.fromMonorepoRoot().run({
          source: { kind: "repository", reference: input.reference },
          projectName: input.projectName,
          signal: abort.signal,
          onProgress: progressFrame,
        });
        if (outcome.kind === "cancelled") return;
        if (outcome.kind === "rejected") {
          throw new Error("a repository scan has no archive to reject");
        }

        if (outcome.failure) {
          logFailure(outcome.failure, input.runId);
          // Terminal. No stage-complete for the step that failed, no result.
          send(
            errorFrame(outcome.failure.code, input.runId, outcome.failure.step),
          );
          return;
        }
        send({ type: "done", result: outcome.result });
      } catch (error) {
        logger.error("[scan/github] unexpected failure", {
          runId: input.runId,
          error: error instanceof Error ? error.message : String(error),
        });
        send(errorFrame("scan_could_not_run", input.runId, "unexpected"));
      } finally {
        input.release();
        input.request.signal.removeEventListener("abort", onRequestAbort);
        closed = true;
        try {
          controller.close();
        } catch {
          // Already closed by a cancelled consumer.
        }
      }
    },
    cancel() {
      // The consumer cancelled. Abort the clone so the subprocess dies now
      // rather than at its wall-clock deadline; the runner still removes the
      // directory.
      abort.abort();
    },
  });

  return new NextResponse(stream, {
    status: 200,
    headers: {
      "Content-Type": NDJSON_CONTENT_TYPE,
      "Cache-Control": "no-store, no-transform",
      // Long-lived proxied streams stall without this on nginx.
      "X-Accel-Buffering": "no",
    },
  });
}

function logFailure(failure: ScanFailure, runId: string): void {
  const { step, code, detail, orphanedAt, rollbackReason } = failure;
  if (step === "workspace") {
    logger.error("[scan/github] could not create the clone workspace", {
      runId,
      // Log-only: every field here can name a server path, so none of it
      // reaches the response body.
      detail,
      // Present only when rollback ALSO failed, i.e. a directory was left
      // behind. Nothing sweeps it until the next process starts, so it is
      // logged distinctly rather than folded into the reason above.
      orphanedAt,
      rollbackReason,
    });
    return;
  }
  logger.warn(
    step === "clone"
      ? "[scan/github] clone failed"
      : "[scan/github] scan could not run",
    { runId, code, detail },
  );
}

export async function GET() {
  // Mirrors POST: when the feature is off the endpoint does not exist at all,
  // so a GET probe cannot distinguish "disabled" from "never built".
  if (!isGitHubScanEnabled(process.env)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return NextResponse.json(
    { error: "Use POST with a GitHub repository reference" },
    { status: 405, headers: { Allow: "POST" } },
  );
}
