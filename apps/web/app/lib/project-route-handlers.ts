import { NextRequest, NextResponse } from "next/server";
import { projectIdSchema } from "./schemas/project-id-schema";
import { guardMutation, readJsonBody } from "./request-guards";
import { getPlatformStore } from "../../lib/platform";
import {
  MAX_PROJECT_TIMESTAMP,
  parseSavedProjectBody,
} from "../../lib/platform/saved-project-body";
import {
  PROJECT_MUTATION_GUARD,
  requirePersistenceOwner,
  requireTenant,
  resolveProjectAccess,
} from "../../lib/platform/require-owner";
import { projectCan, type ProjectCan } from "../../lib/platform/project-access";
import type { ProjectPrecondition } from "../../lib/platform/saved-projects-store";

/**
 * One project's handlers, shared by both addressable routes (D-A8):
 *
 *   /api/projects/[projectId]                    personal-tenant alias
 *   /api/tenants/[ownerId]/projects/[projectId]  anything a grantee reaches
 *
 * They share an implementation on purpose. Two copies of an authorization
 * path is how one of them ends up with the weaker check — and here the weaker
 * check is cross-tenant project access.
 *
 * Every handler resolves access ONCE via `resolveProjectAccess` and then uses
 * the ordinary owner-scoped store for the project's real owner. The store's
 * statements never learn about grants (P-A3).
 */

function invalidId() {
  return NextResponse.json(
    {
      error: "validation",
      message: "Invalid project ID format",
      statusCode: 400,
    },
    { status: 400 },
  );
}

function notFound() {
  return NextResponse.json(
    { error: "not_found", message: "Project not found", statusCode: 404 },
    { status: 404 },
  );
}

/**
 * A 404 here is only ever reachable AFTER access has been granted, so it
 * cannot be used to probe another tenant: a caller with no access is refused
 * with 403 before any row is read (D-A4).
 */
function persistenceError(kind: string, message: string) {
  return NextResponse.json(
    { error: kind, message, statusCode: 500 },
    { status: 500 },
  );
}

/**
 * H1.4. `If-Match` carries the monotonic `rev` in its canonical form,
 * `rev:<n>`, and a bare number is still read as the LEGACY `updated_at`
 * clock.
 *
 * The two forms are TAGGED, not told apart by magnitude. A heuristic ("big
 * numbers are timestamps") would silently mis-read a precondition the day a
 * project reaches a large rev, and a mis-read precondition is a lost update
 * that nothing downstream can detect. A client that sends neither form gets
 * 400 rather than an unconditional write.
 *
 * Compatibility decision: the bare form is ACCEPTED, not rejected. Rejecting
 * it would 409 every already-loaded personal-tenant tab until its next
 * reload, and H1.4's own acceptance criterion is that the single-user flow is
 * unchanged. `updated_at` remains unsafe under multi-seat, which is why the
 * server answers with a rev ETag: a client that echoes what it is given
 * upgrades itself on its next write.
 */
function malformedIfMatch(): {
  ok: false;
  response: NextResponse;
} {
  return {
    ok: false,
    response: NextResponse.json(
      {
        error: "validation",
        message: "Invalid If-Match precondition",
        statusCode: 400,
      },
      { status: 400 },
    ),
  };
}

/**
 * Canonical `rev:<n>` must be a non-negative safe integer. `Number("9"×400)`
 * is `Infinity` and `Number("9007199254740993")` rounds; either would reach
 * SQLite as a value that is not the client's token (409/500 instead of 400).
 * Length > 16 cannot be a safe integer (`MAX_SAFE_INTEGER` is 16 digits).
 */
function parseNonNegativeSafeInteger(digits: string): number | null {
  if (digits.length === 0 || digits.length > 16) return null;
  const n = Number(digits);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return n;
}

function parseIfMatch(
  request: NextRequest,
):
  | { ok: true; expected?: ProjectPrecondition }
  | { ok: false; response: NextResponse } {
  const raw = request.headers.get("If-Match");
  if (raw == null || raw === "" || raw === "*") return { ok: true };
  const trimmed = raw.trim().replace(/^W\//, "").replaceAll('"', "");

  const revMatch = /^rev:(\d+)$/.exec(trimmed);
  if (revMatch) {
    const rev = parseNonNegativeSafeInteger(revMatch[1] ?? "");
    if (rev === null) return malformedIfMatch();
    return { ok: true, expected: { rev } };
  }

  // The bare number is the LEGACY `updatedAt` clock, so it must be a whole
  // number inside the same bound the body enforces: `1.5`, `1e300` or `-1`
  // would otherwise reach the `CAST(... AS BIGINT)` bind and 500 on Postgres.
  const legacy = Number(trimmed);
  if (
    !Number.isSafeInteger(legacy) ||
    legacy < 0 ||
    legacy > MAX_PROJECT_TIMESTAMP
  ) {
    return malformedIfMatch();
  }
  return { ok: true, expected: { updatedAt: legacy } };
}

function cannotDelete(): NextResponse {
  return NextResponse.json(
    {
      error: "forbidden",
      message:
        "Only the project's creator, a workspace admin or an organisation admin may delete it",
      statusCode: 403,
    },
    { status: 403 },
  );
}

function insufficientRole(): NextResponse {
  return NextResponse.json(
    {
      error: "forbidden",
      message: "Your access to this project is read-only",
      statusCode: 403,
    },
    { status: 403 },
  );
}

/**
 * Authenticate, then rate-limit. Reversing that lets unsigned traffic exhaust
 * the IP-keyed write budget (429) before `resolveProjectAccess` can 401.
 * JWT is checked here and again inside `resolveProjectAccess`; that is
 * cheap. Resolving *project* access twice is what this avoids.
 */
async function gateProjectMutation(
  request: NextRequest,
): Promise<NextResponse | null> {
  const owner = await requirePersistenceOwner(request);
  if (!owner.ok) return owner.response;
  return guardMutation(request, PROJECT_MUTATION_GUARD);
}

/**
 * Create a project owned by `ownerId` — the personal tenant, or an org.
 *
 * Authorization is `requireTenant`, not `requirePersistenceOwner`: there is no
 * project yet to resolve access against, so the question is "may this caller
 * act as this owner". It answers `self` for a personal tenant and the org role
 * for a member, which is exactly the distinction the two URL shapes need — so
 * both routes reach the same single check rather than each carrying its own.
 *
 * Any org member may create in the org (H1.3: `member` is full project
 * read-write; `owner` gates org administration, not project data).
 */
export async function handleProjectCreate(
  request: NextRequest,
  ownerId: string,
): Promise<NextResponse> {
  const tenant = await requireTenant(request, ownerId);
  if (!tenant.ok) return tenant.response;

  const gate = guardMutation(request, PROJECT_MUTATION_GUARD);
  if (gate) return gate;

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return parsedBody.response;
  const parsedProject = parseSavedProjectBody(parsedBody.body);
  if (!parsedProject.ok) {
    return NextResponse.json(
      {
        error: "validation",
        message: parsedProject.message,
        statusCode: 400,
      },
      { status: 400 },
    );
  }

  const store = getPlatformStore();
  const created = await store
    .projectsFor(tenant.tenantId)
    .createProjectRecord(parsedProject.project, tenant.userId);
  if (!created.success) {
    const status = created.error.kind === "Conflict" ? 409 : 500;
    return NextResponse.json(
      {
        error: created.error.kind,
        message: created.error.message,
        statusCode: status,
      },
      { status },
    );
  }
  await store.markProjectsInitialized(tenant.tenantId);
  return NextResponse.json(created.value, { status: 201 });
}

/**
 * List every project owned by `ownerId` — the personal tenant, or an org.
 *
 * Added for the tenant switcher (P-U5): the tenant collection route carried
 * only POST, so an org member could create a project in the org but never see
 * it again. Same shape as the personal `GET /api/projects` (which now calls
 * this too, so the two addresses cannot drift): `projects`, `initialized`,
 * and the tenant's `ownerId` so the client can stamp what it fetched.
 *
 * Authorization is `requireTenant`, matching creation: any org member may
 * read the org's list (H1.3 — org role gates administration, not project
 * data).
 */
export async function handleProjectList(
  request: NextRequest,
  ownerId: string,
): Promise<NextResponse> {
  const tenant = await requireTenant(request, ownerId);
  if (!tenant.ok) return tenant.response;

  const store = getPlatformStore();
  const port = store.projectsFor(tenant.tenantId);
  const loaded = await port.loadProjects();
  if (!loaded.success) {
    return persistenceError("persistence", loaded.error.message);
  }
  // What this caller may do with each project, from the same rule the item
  // routes apply. The server stays the judge; this only lets a screen hide
  // what would be refused.
  const can: Record<string, ProjectCan> = {};
  if (tenant.access === "self") {
    for (const p of loaded.value)
      can[p.id] = projectCan({ kind: "personal-owner" });
  } else {
    const creators = await port.listCreators();
    for (const p of loaded.value) {
      can[p.id] = projectCan({
        kind: "org-member",
        orgRole: tenant.access,
        actorId: tenant.userId,
        creatorId: creators.get(p.id) ?? null,
      });
    }
  }
  return NextResponse.json({
    projects: loaded.value,
    initialized: await store.isProjectsInitialized(tenant.tenantId),
    ownerId: tenant.tenantId,
    can,
  });
}

export async function handleProjectGet(
  request: NextRequest,
  ownerId: string,
  projectId: string,
): Promise<NextResponse> {
  const parsed = projectIdSchema.safeParse(projectId);
  if (!parsed.success) return invalidId();

  const access = await resolveProjectAccess(request, ownerId, parsed.data);
  if (!access.ok) return access.response;

  const found = await getPlatformStore()
    .projectsFor(access.ownerId)
    .getProjectWithRev(parsed.data);
  if (!found.success) {
    return persistenceError("persistence", found.error.message);
  }
  if (!found.value) return notFound();
  // Echo-able precondition: a client that copies this ETag onto the next
  // PUT upgrades from the legacy `updatedAt` If-Match to `rev:<n>`.
  return NextResponse.json(found.value.project, {
    headers: { ETag: `"rev:${found.value.rev}"` },
  });
}

export async function handleProjectPut(
  request: NextRequest,
  ownerId: string,
  projectId: string,
): Promise<NextResponse> {
  const gate = guardMutation(request, PROJECT_MUTATION_GUARD);
  if (gate) return gate;

  const parsedId = projectIdSchema.safeParse(projectId);
  if (!parsedId.success) return invalidId();

  const access = await resolveProjectAccess(request, ownerId, parsedId.data);
  if (!access.ok) return access.response;
  if (!access.can.write) return insufficientRole();

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return parsedBody.response;
  const parsedProject = parseSavedProjectBody(parsedBody.body);
  if (!parsedProject.ok) {
    return NextResponse.json(
      { error: "validation", message: parsedProject.message, statusCode: 400 },
      { status: 400 },
    );
  }
  if (parsedProject.project.id !== parsedId.data) {
    return NextResponse.json(
      {
        error: "validation",
        message: "Project id in the body must match the URL",
        statusCode: 400,
      },
      { status: 400 },
    );
  }

  const precondition = parseIfMatch(request);
  if (!precondition.ok) return precondition.response;

  const store = getPlatformStore();
  const port = store.projectsFor(access.ownerId);
  const updated = await port.putProject(
    parsedProject.project,
    precondition.expected,
    access.actorUserId,
  );
  if (updated.success) {
    await store.markProjectsInitialized(access.ownerId);
    // The new rev goes back as the ETag, so the next write can send a rev
    // precondition without the client having to know how revs are produced.
    return NextResponse.json(updated.value.project, {
      headers: { ETag: `"rev:${updated.value.rev}"` },
    });
  }
  if (updated.error.kind === "Conflict") {
    return NextResponse.json(
      { error: "Conflict", message: updated.error.message, statusCode: 409 },
      { status: 409 },
    );
  }
  if (updated.error.kind === "NotFound") {
    // Create-on-missing is OWNER-only. A write grant authorises editing THE
    // shared project; letting it mint new rows in the owner's tenant would
    // turn "can edit one project" into "can insert projects as the owner"
    // (review flag on #652). A grantee whose target vanished gets 404.
    if (!access.can.create) {
      return NextResponse.json(
        { error: "not_found", message: "No such project", statusCode: 404 },
        { status: 404 },
      );
    }
    const created = await port.createProjectRecord(
      parsedProject.project,
      access.actorUserId,
    );
    if (!created.success) {
      return persistenceError(created.error.kind, created.error.message);
    }
    await store.markProjectsInitialized(access.ownerId);
    return NextResponse.json(created.value, { status: 201 });
  }
  return persistenceError(updated.error.kind, updated.error.message);
}

export async function handleProjectDelete(
  request: NextRequest,
  ownerId: string,
  projectId: string,
): Promise<NextResponse> {
  const gate = guardMutation(request, PROJECT_MUTATION_GUARD);
  if (gate) return gate;

  const parsed = projectIdSchema.safeParse(projectId);
  if (!parsed.success) return invalidId();

  const access = await resolveProjectAccess(request, ownerId, parsed.data);
  if (!access.ok) return access.response;
  // A write grant is per-project and must not be able to delete the row it
  // was lent; a grantee leaves by having their grant revoked.
  if (!access.can.delete) return cannotDelete();

  const store = getPlatformStore();
  // The store decides again from the role and creator it reads in the delete's
  // own transaction, so a role removed a moment ago does not count.
  let outcome;
  try {
    outcome = await store
      .projectsFor(access.ownerId)
      .deleteProjectAs(parsed.data, access.actorUserId);
  } catch (error) {
    return persistenceError(
      "SerializationFailed",
      error instanceof Error ? error.message : "Failed to delete saved project",
    );
  }
  if (outcome.kind === "refused") return cannotDelete();
  await store.markProjectsInitialized(access.ownerId);
  return NextResponse.json({ ok: true });
}
