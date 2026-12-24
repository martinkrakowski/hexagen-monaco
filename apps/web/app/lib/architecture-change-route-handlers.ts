import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { projectMode, type SavedProject } from "@hexagen/shared";
import {
  applyCommands,
  type ProjectSpec,
} from "@hexagen/project-configuration";
import { wizardToManifest } from "@hexagen/wizard-orchestration";
import { enforceDailyQuota } from "../../lib/enforce-quota";
import type { ChangeKey } from "../../lib/platform/architecture-changes-store";
import {
  requirePersistenceOwner,
  resolveProjectAccess,
} from "../../lib/platform/require-owner";
import { getPlatformStore } from "../../lib/platform/store";
import { checkRateLimit } from "../../lib/rate-limiter";
import { logger } from "../../lib/structured-logger";
import { readCappedBody } from "./capped-body";
import { isImportedFormState } from "./imported-manifest";
import { isSameOrigin } from "./request-guards";
import { projectIdSchema } from "./schemas/project-id-schema";
import { createSSEResponse } from "./sse-helpers";
import { getProposeArchitectureChangeUseCase } from "./wire.server";

/**
 * Propose, accept, reject and undo, shared by both address forms. A null
 * `ownerId` means the caller's own account.
 */

/** Longest time for one proposal, over both model calls. */
export const PROPOSAL_TIME_LIMIT_MS = 10 * 60_000;

const MAX_BODY_BYTES = 16_000;
const MODEL_CALLS = 2;

const proposeBody = z
  .object({ intent: z.string().trim().min(1).max(2_000) })
  .strict();

const ACTIONS = ["accept", "reject", "undo"] as const;
type Action = (typeof ACTIONS)[number];

function refuse(
  status: number,
  error: string,
  message: string,
  headers?: Record<string, string>,
): NextResponse {
  return NextResponse.json(
    { error, message, statusCode: status },
    { status, headers },
  );
}

const notAvailable = () => refuse(404, "not_found", "Not available");
const changeNotFound = () => refuse(404, "not_found", "Change not found");
const projectChanged = () =>
  refuse(409, "project_changed", "The project changed. Ask again.");

interface Target {
  ownerId: string;
  projectId: string;
  actorId: string;
  project: SavedProject;
  rev: number;
}

/** Every check that comes before a body is read or anything is counted. */
async function openTarget(
  request: NextRequest,
  requestedOwner: string | null,
  projectId: string,
): Promise<
  { ok: true; target: Target } | { ok: false; response: NextResponse }
> {
  const stop = (response: NextResponse) => ({ ok: false as const, response });

  if (process.env.ARCHITECTURE_CHANGES !== "on") return stop(notAvailable());
  if (!isSameOrigin(request)) {
    return stop(refuse(403, "forbidden", "Cross-origin request rejected"));
  }
  const caller = await requirePersistenceOwner(request);
  if (!caller.ok) return stop(caller.response);
  const rate = checkRateLimit(
    request,
    10,
    60_000,
    caller.ownerId,
    "architecture",
  );
  if (!rate.allowed) {
    return stop(
      refuse(429, "rate_limited", "Too many requests. Please slow down.", {
        "Retry-After": "60",
      }),
    );
  }
  const id = projectIdSchema.safeParse(projectId);
  if (!id.success) {
    return stop(refuse(400, "validation", "Invalid project ID format"));
  }
  const access = await resolveProjectAccess(
    request,
    requestedOwner ?? caller.ownerId,
    id.data,
  );
  if (!access.ok) return stop(access.response);
  if (!access.can.write) {
    // The same answer as for no access at all.
    return stop(
      NextResponse.json(
        {
          error: "forbidden",
          message: "You do not have access to this project",
          statusCode: 403,
        },
        { status: 403 },
      ),
    );
  }

  const found = await getPlatformStore()
    .projectsFor(access.ownerId)
    .getProjectWithRev(id.data);
  if (!found.success) {
    return stop(refuse(500, "persistence", "Unable to load the project"));
  }
  if (!found.value) {
    return stop(refuse(404, "not_found", "Project not found"));
  }
  const { project, rev } = found.value;
  if (projectMode(project) === "brownfield") {
    return stop(
      refuse(
        409,
        "brownfield_mode",
        "This is a brownfield workbook. Architecture changes are greenfield-only.",
      ),
    );
  }
  if (isImportedFormState(project.formState)) {
    return stop(
      refuse(
        409,
        "imported_project",
        "Architecture changes are not available for imported projects yet.",
      ),
    );
  }
  return {
    ok: true,
    target: {
      ownerId: access.ownerId,
      projectId: id.data,
      actorId: access.actorUserId,
      project,
      rev,
    },
  };
}

async function readJson(request: NextRequest): Promise<unknown> {
  const body = await readCappedBody(request, MAX_BODY_BYTES);
  if (body.kind !== "ok") return undefined;
  try {
    return JSON.parse(body.text || "{}");
  } catch {
    return undefined;
  }
}

export async function handleArchitecturePropose(
  request: NextRequest,
  requestedOwner: string | null,
  projectId: string,
): Promise<Response> {
  const opened = await openTarget(request, requestedOwner, projectId);
  if (!opened.ok) return opened.response;
  const { target } = opened;

  const body = proposeBody.safeParse(await readJson(request));
  if (!body.success) {
    return refuse(400, "validation", "Send an intent of 1 to 2,000 characters");
  }

  // Each model call counts, so both are reserved and the unused are returned.
  const reserved: Array<() => void> = [];
  for (let call = 0; call < MODEL_CALLS; call++) {
    const quota = await enforceDailyQuota(request, "chat");
    if (!quota.ok) {
      for (const giveBack of reserved) giveBack();
      return quota.response;
    }
    reserved.push(() => quota.refund?.({ includeTotal: true }));
  }

  const abort = new AbortController();
  const cancel = () => abort.abort();
  if (request.signal.aborted) cancel();
  request.signal.addEventListener("abort", cancel, { once: true });

  return createSSEResponse(
    async (stream) => {
      const send = (event: string, data: unknown) => {
        try {
          stream.send(event, data);
        } catch {
          // The connection is closed.
        }
      };
      const heartbeat = stream.startHeartbeat();
      let timedOut = false;
      const limit = setTimeout(() => {
        timedOut = true;
        cancel();
      }, PROPOSAL_TIME_LIMIT_MS);
      let calls = 0;
      try {
        send("started", {});
        // Ends the wait even if a model call does not heed the signal.
        const aborted = new Promise<null>((resolve) => {
          if (abort.signal.aborted) resolve(null);
          abort.signal.addEventListener("abort", () => resolve(null));
        });
        const outcome = await Promise.race([
          getProposeArchitectureChangeUseCase(() => calls++).execute({
            request: body.data.intent,
            spec: target.project.formState as unknown as ProjectSpec,
            signal: abort.signal,
          }),
          aborted,
        ]);
        if (outcome === null || abort.signal.aborted) {
          send("failed", { code: timedOut ? "timed_out" : "cancelled" });
        } else if (!outcome.success) {
          send("failed", { code: outcome.error });
        } else if (outcome.value.kind === "question") {
          send("question", { question: outcome.value.question });
        } else {
          const { commands, explanation, summary } = outcome.value;
          const change = await getPlatformStore().architectureChanges.create({
            ownerId: target.ownerId,
            projectId: target.projectId,
            createdBy: target.actorId,
            baseRev: target.rev,
            request: body.data.intent,
            commands,
          });
          send("proposal", {
            changeId: change.id,
            explanation,
            changes: summary.changes,
            removesManyContexts: summary.removesManyContexts,
            expiresAt: change.expiresAt,
          });
        }
      } catch (error) {
        logger.error("[architecture-change] proposal failed", { error });
        send("failed", { code: "internal_error" });
      } finally {
        clearTimeout(limit);
        clearInterval(heartbeat);
        request.signal.removeEventListener("abort", cancel);
        for (const giveBack of reserved.slice(calls)) giveBack();
        try {
          stream.controller.close();
        } catch {
          // Already closed by the caller.
        }
      }
    },
    undefined,
    cancel,
  );
}

export async function handleArchitectureDecision(
  request: NextRequest,
  requestedOwner: string | null,
  projectId: string,
  changeId: string,
  action: string,
): Promise<NextResponse> {
  if (!ACTIONS.includes(action as Action)) return notAvailable();
  const opened = await openTarget(request, requestedOwner, projectId);
  if (!opened.ok) return opened.response;
  const { target } = opened;

  // Only the ids in the address count: a body that carries anything is refused.
  const body = await readJson(request);
  if (!z.object({}).strict().safeParse(body).success) {
    return refuse(400, "validation", "This request takes no body");
  }

  const changes = getPlatformStore().architectureChanges;
  const key: ChangeKey = {
    ownerId: target.ownerId,
    projectId: target.projectId,
    changeId,
  };
  const change = await changes.find(key);
  // Only the person who asked may accept or reject.
  if (!change || (action !== "undo" && change.createdBy !== target.actorId)) {
    return changeNotFound();
  }
  const notOpen = () =>
    refuse(
      409,
      "change_closed",
      "This change can no longer be decided or undone.",
    );

  let outcome;
  if (action === "reject") {
    outcome = await changes.reject(key);
  } else if (action === "undo") {
    outcome = await changes.undo(key, target.actorId);
  } else {
    if (change.status !== "proposed") return notOpen();
    if (change.baseRev !== target.rev) return projectChanged();
    const applied = applyCommands(
      target.project.formState as unknown as ProjectSpec,
      change.commands,
      () => crypto.randomUUID(),
    );
    if (!applied.success) return projectChanged();
    const formState = applied.value.spec;
    const updatedAt = Date.now();
    // The same text the wizard saves for a project it edits.
    const manifestYaml = JSON.stringify(
      wizardToManifest(
        formState as unknown as Parameters<typeof wizardToManifest>[0],
      ),
    );
    outcome = await changes.accept(key, target.actorId, {
      name: target.project.name,
      payload: JSON.stringify({
        ...target.project,
        formState,
        manifestYaml,
        updatedAt,
      }),
      updatedAt,
    });
  }

  if (outcome.kind === "missing") return changeNotFound();
  if (outcome.kind === "not_open") return notOpen();
  if (outcome.kind === "changed") return projectChanged();
  if (action === "reject") {
    return NextResponse.json({ changeId, status: "rejected" });
  }
  const written = await getPlatformStore()
    .projectsFor(target.ownerId)
    .getProjectWithRev(target.projectId);
  if (!written.success || !written.value) {
    return refuse(500, "persistence", "Unable to load the project");
  }
  return NextResponse.json(
    {
      changeId,
      status: action === "accept" ? "accepted" : "undone",
      project: written.value.project,
    },
    { headers: { ETag: `"rev:${written.value.rev}"` } },
  );
}
