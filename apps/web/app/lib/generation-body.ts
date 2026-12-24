import { NextResponse } from "next/server";
import { readCappedBody } from "./capped-body";

/** Largest request body `/api/generate` and `/api/export/*` accept. */
export const MAX_GENERATION_REQUEST_BYTES = 2 * 1024 * 1024;

export type GenerationBody<T> =
  | { ok: true; body: T }
  | { ok: false; response: NextResponse };

function refuse(status: number, error: string) {
  return {
    ok: false,
    response: NextResponse.json({ error }, { status }),
  } as const;
}

/**
 * Read the JSON object a route was sent, within `maxBytes` (by default the
 * limit of the generation and export routes). The fields stay untrusted.
 */
export async function readGenerationBody<T extends object>(
  request: Request,
  maxBytes = MAX_GENERATION_REQUEST_BYTES,
): Promise<GenerationBody<T>> {
  const capped = await readCappedBody(request, maxBytes);
  if (capped.kind === "too-large") {
    return refuse(413, "Request body is too large");
  }
  if (capped.kind === "unreadable") {
    return refuse(400, "Could not read the request body");
  }

  let body: unknown;
  try {
    body = JSON.parse(capped.text);
  } catch {
    return refuse(400, "Invalid JSON");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return refuse(400, "Body must be a JSON object");
  }
  return { ok: true, body: body as T };
}

/**
 * `Content-Disposition` of a ZIP answer. A header holds Latin-1 only and no
 * line break, and a project name may have either.
 */
export function zipAttachment(filename: string): string {
  return `attachment; filename="${filename.replace(/[^\w.-]+/g, "_")}"`;
}
