import type { ChangeEntry } from "@hexagen/project-configuration";
import type { SavedProject } from "@hexagen/shared";
import { fetchWithCsrf } from "../csrf-fetch";

/**
 * Client of the architecture change routes. Every answer becomes a value with
 * a code; message texts from the server or the network are never passed on.
 */

/** Codes a proposal stream can end with. */
const STREAM_CODES = [
  "not_understood",
  "invalid_answer",
  "model_unavailable",
  "cancelled",
  "too_large",
  "invalid_project",
  "internal_error",
  "timed_out",
] as const;

/** Codes a refused request names in `error`, by status. */
const NAMED_REFUSALS: Readonly<Record<number, readonly string[]>> = {
  409: [
    "brownfield_mode",
    "imported_project",
    "project_changed",
    "change_closed",
  ],
  500: ["persistence"],
};

const STATUS_CODES = {
  400: "validation",
  401: "signed_out",
  403: "forbidden",
  404: "not_available",
  429: "rate_limited",
} as const;

export type ArchitectureChangeCode =
  | (typeof STREAM_CODES)[number]
  | (typeof STATUS_CODES)[keyof typeof STATUS_CODES]
  | "brownfield_mode"
  | "imported_project"
  | "project_changed"
  | "change_closed"
  | "persistence"
  | "daily_limit"
  | "limit_unavailable"
  /** The stream ended without a result. */
  | "no_answer"
  | "network"
  | "unknown";

/** The project a change is asked for. A null tenant is the caller's account. */
export interface ChangeTarget {
  projectId: string;
  tenantId: string | null;
}

export interface ArchitectureProposal {
  changeId: string;
  explanation: string;
  changes: ChangeEntry[];
  removesManyContexts: boolean;
  expiresAt: number;
}

export type ProposeOutcome =
  | { kind: "proposal"; proposal: ArchitectureProposal }
  | { kind: "question"; question: string }
  | { kind: "failed"; code: ArchitectureChangeCode };

export type DecisionAction = "accept" | "reject" | "undo";

export type DecisionOutcome =
  /**
   * `project` is null for a rejection. `rev` is the version from the ETag, and
   * null when that is missing or malformed: the page must then read the
   * project again before it writes.
   */
  | { kind: "done"; project: SavedProject | null; rev: string | null }
  | { kind: "failed"; code: ArchitectureChangeCode };

const failed = (code: ArchitectureChangeCode) =>
  ({ kind: "failed", code }) as const;

function changesUrl({ projectId, tenantId }: ChangeTarget): string {
  const project = encodeURIComponent(projectId);
  return tenantId === null
    ? `/api/projects/${project}/changes`
    : `/api/tenants/${encodeURIComponent(tenantId)}/projects/${project}/changes`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

async function refusalCode(
  response: Response,
): Promise<ArchitectureChangeCode> {
  const body = asRecord(await response.json().catch(() => null));
  const { status } = response;
  // The daily limit answers name the kind of limit, or `success: false`.
  if (status === 429 && typeof body.kind === "string") return "daily_limit";
  if (status === 503 && body.success === false) return "limit_unavailable";
  const named = NAMED_REFUSALS[status]?.find((code) => code === body.error);
  if (named) return named as ArchitectureChangeCode;
  return STATUS_CODES[status as keyof typeof STATUS_CODES] ?? "unknown";
}

/** The result a stream event carries, or null for an event that carries none. */
function readEvent(frame: string): ProposeOutcome | null {
  let event = "";
  let data = "";
  // Comment lines (heartbeats) start with ":" and match neither field.
  for (const line of frame.split("\n")) {
    if (line.startsWith("event: ")) event = line.slice(7);
    else if (line.startsWith("data: ")) data += line.slice(6);
  }
  if (!["proposal", "question", "failed"].includes(event)) return null;
  let value: Record<string, unknown>;
  try {
    value = asRecord(JSON.parse(data));
  } catch {
    return failed("unknown");
  }
  if (event === "failed") {
    return failed(
      STREAM_CODES.find((code) => code === value.code) ?? "unknown",
    );
  }
  if (event === "question") {
    return typeof value.question === "string"
      ? { kind: "question", question: value.question }
      : failed("unknown");
  }
  const { changeId, explanation, changes, removesManyContexts, expiresAt } =
    value;
  if (
    typeof changeId !== "string" ||
    typeof explanation !== "string" ||
    !Array.isArray(changes) ||
    typeof removesManyContexts !== "boolean" ||
    typeof expiresAt !== "number"
  ) {
    return failed("unknown");
  }
  return {
    kind: "proposal",
    proposal: {
      changeId,
      explanation,
      changes: changes as ChangeEntry[],
      removesManyContexts,
      expiresAt,
    },
  };
}

async function readStream(
  body: ReadableStream<Uint8Array>,
): Promise<ProposeOutcome> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return failed("no_answer");
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const outcome = readEvent(frame);
        if (outcome) return outcome;
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

/** Ask for a change. Aborting `signal` ends the work on the server too. */
export async function proposeArchitectureChange(
  target: ChangeTarget,
  intent: string,
  signal: AbortSignal,
): Promise<ProposeOutcome> {
  try {
    const response = await fetchWithCsrf(changesUrl(target), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ intent }),
      signal,
    });
    if (!response.ok) return failed(await refusalCode(response));
    if (!response.body) return failed("no_answer");
    return await readStream(response.body);
  } catch {
    return failed(signal.aborted ? "cancelled" : "network");
  }
}

export async function decideArchitectureChange(
  target: ChangeTarget,
  changeId: string,
  action: DecisionAction,
): Promise<DecisionOutcome> {
  try {
    const response = await fetchWithCsrf(
      `${changesUrl(target)}/${encodeURIComponent(changeId)}/${action}`,
      { method: "POST" },
    );
    if (!response.ok) return failed(await refusalCode(response));
    const body = asRecord(await response.json().catch(() => null));
    if (action === "reject") {
      return { kind: "done", project: null, rev: null };
    }
    const project = asRecord(body.project);
    if (project.id !== target.projectId) return failed("unknown");
    const etag = response.headers.get("ETag") ?? "";
    const rev = etag.replace(/^W\//, "").replaceAll('"', "");
    return {
      kind: "done",
      project: project as unknown as SavedProject,
      rev: /^rev:\d+$/.test(rev) ? rev : null,
    };
  } catch {
    return failed("network");
  }
}
