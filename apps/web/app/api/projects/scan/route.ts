import { NextRequest, NextResponse } from "next/server";
import { readCappedForm } from "@/lib/capped-body";
import { guardMutation } from "@/lib/request-guards";
import {
  openScanQuota,
  type ScanQuotaGate,
} from "@/lib/project-scan/scan-quota";
import { LocalScanRunner } from "@/lib/project-scan/local-scan-runner.adapter";
import {
  MAX_PROJECT_NAME_CHARS,
  MAX_SCAN_REQUEST_BYTES,
  MAX_SCAN_ZIP_BYTES,
} from "@/lib/project-scan/limits";
import * as slots from "@/lib/project-scan/scan-slots";
import { isUploadScanEnabled } from "@/lib/project-scan/upload-scan";
import { logger } from "../../../../lib/structured-logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Zip uploads are expensive (unpack + CLI). Isolated, tight budget. */
const SCAN_MUTATION_GUARD = {
  maxRequests: 5,
  windowMs: 60_000,
  keyPrefix: "project-scan",
} as const;

/** Duck-type File: `instanceof File` fails across Node vs jsdom realms. */
function isUploadedFile(value: FormDataEntryValue | null): value is File {
  return (
    typeof value === "object" &&
    value !== null &&
    "arrayBuffer" in value &&
    typeof (value as File).arrayBuffer === "function" &&
    typeof (value as File).name === "string" &&
    typeof (value as File).size === "number"
  );
}

function isZipFile(file: File): boolean {
  const name = file.name.toLowerCase();
  if (name.endsWith(".zip")) return true;
  const type = file.type.toLowerCase();
  return (
    type === "application/zip" ||
    type === "application/x-zip-compressed" ||
    type === "application/octet-stream"
  );
}

function scanBusy(): NextResponse {
  const retryAfterSeconds = slots.SCAN_BUSY_RETRY_SECONDS;
  return NextResponse.json(
    { error: slots.SCAN_BUSY_MESSAGE, reason: "busy", retryAfterSeconds },
    { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } },
  );
}

function notFound(): NextResponse {
  return NextResponse.json({ error: "Not found" }, { status: 404 });
}

export async function POST(request: NextRequest) {
  // Before the guard, the quota and the body. Read at call time.
  if (!isUploadScanEnabled(process.env)) return notFound();

  // Rate limit first. It is the cheapest rejection, and a cross-origin or
  // flooding caller must not be handed an anonymous-session cookie.
  const gate = guardMutation(request, SCAN_MUTATION_GUARD);
  if (gate) return gate;

  // Quota is the second, separate gate: `guardMutation` bounds how fast this IP
  // may scan, `openScanQuota` bounds how much the account may scan today.
  return handleScanRequest(request, await openScanQuota(request));
}

async function handleScanRequest(
  request: NextRequest,
  quota: ScanQuotaGate,
): Promise<NextResponse> {
  // Peek, not consume: turn an exhausted caller away before their zip is read
  // into memory. This cannot double-charge with the `quota.charge()` below,
  // because a peek never counts.
  const exhausted = quota.precheck();
  if (exhausted) return exhausted;
  // Before the body is read: a busy server holds no upload in memory.
  if (!slots.scanSlotAvailable()) return scanBusy();

  // Counted while it is read, so a body that declares no length is held to the
  // same limit as one that does. The zip part has its own limit below.
  const read = await readCappedForm(request, MAX_SCAN_REQUEST_BYTES);
  if (read.kind === "too-large") {
    return NextResponse.json(
      {
        error: `Request body is too large (exceeds ${MAX_SCAN_REQUEST_BYTES.toLocaleString()} bytes)`,
      },
      { status: 413 },
    );
  }
  if (read.kind === "unreadable") {
    return NextResponse.json(
      { error: "Could not read the request body" },
      { status: 400 },
    );
  }
  if (read.kind === "not-a-form") {
    return NextResponse.json(
      { error: "Request body must be multipart form data" },
      { status: 400 },
    );
  }
  const form = read.form;

  const nameField = form.get("name");
  const projectName = typeof nameField === "string" ? nameField.trim() : "";
  if (projectName.length === 0) {
    return NextResponse.json(
      { error: "Project name is required" },
      { status: 400 },
    );
  }
  if (projectName.length > MAX_PROJECT_NAME_CHARS) {
    return NextResponse.json(
      { error: `Project name exceeds ${MAX_PROJECT_NAME_CHARS} characters` },
      { status: 400 },
    );
  }

  const zipField = form.get("zip");
  if (!isUploadedFile(zipField) || zipField.size === 0) {
    return NextResponse.json(
      { error: "A zip file is required" },
      { status: 400 },
    );
  }
  if (!isZipFile(zipField)) {
    return NextResponse.json(
      { error: "Upload must be a .zip archive" },
      { status: 400 },
    );
  }
  if (zipField.size > MAX_SCAN_ZIP_BYTES) {
    return NextResponse.json(
      {
        error: `Zip is too large (exceeds ${MAX_SCAN_ZIP_BYTES.toLocaleString()} bytes)`,
      },
      { status: 400 },
    );
  }

  let buffer: Buffer;
  try {
    buffer = Buffer.from(await zipField.arrayBuffer());
  } catch (err) {
    logger.error("Failed to read uploaded zip", {
      error: err instanceof Error ? err.message : String(err),
    });
    return NextResponse.json(
      { error: "Could not read the uploaded zip" },
      { status: 400 },
    );
  }

  // The slot comes before the charge, so a refused scan is not counted.
  const release = slots.acquireScanSlot();
  if (!release) return scanBusy();

  // Charge here and only here. Everything above is cheap validation and stays
  // free, so a malformed upload never burns a credit; below this line the CLI
  // subprocess is the point of no return. One request, one charge.
  const denied = quota.charge();
  if (denied) {
    release();
    return denied;
  }

  try {
    const outcome = await LocalScanRunner.fromMonorepoRoot().run({
      source: { kind: "zip", bytes: buffer },
      projectName,
    });
    if (outcome.kind === "rejected") {
      return NextResponse.json(
        { error: outcome.message, reason: outcome.reason },
        { status: 400 },
      );
    }
    // No signal is passed, so an upload scan is never cancelled.
    if (outcome.kind === "cancelled") throw new Error("scan cancelled");
    // The upload answer carries neither of these two.
    const { findings, layoutTooLarge, ...result } = outcome.result;
    return NextResponse.json(result);
  } catch (err) {
    logger.error("Project scan failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return NextResponse.json(
      {
        verdict: "could-not-run",
        exitCode: null,
        projectName,
        layoutExcerpt: null,
        filesScanned: null,
        reportMarkdown: null,
        errorMessage: "Unexpected error running hexagen scan.",
      },
      { status: 200 },
    );
  } finally {
    release();
  }
}

export async function GET() {
  if (!isUploadScanEnabled(process.env)) return notFound();
  return NextResponse.json(
    { error: "Use POST with multipart zip and name" },
    { status: 405, headers: { Allow: "POST" } },
  );
}
