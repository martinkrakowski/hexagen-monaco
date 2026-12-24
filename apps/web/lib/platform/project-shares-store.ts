import type { PlatformDb, PlatformDbSession } from "./db";
import { appendAudit } from "./audit-log-store";
import { projectRightsInTx } from "./project-access-tx";

/**
 * Grants on a project (P-A3).
 *
 * A grant is NOT ownership. `saved_projects` keeps its `PK (owner_id, id)` and
 * every statement in `saved-projects-store` stays `WHERE owner_id = ?`; this
 * table sits beside it and answers a different question — who ELSE may reach
 * a row. That separation is what keeps the owner store untouched: access
 * resolution happens once per request, and the owner-scoped store is then
 * built for the project's real owner.
 *
 * ASYNC BY DECISION (D-A9), like `orgs-store` and `teams-store`.
 */

/** Who a grant is made to. A team is a grantee, never an owner (D-A1). */
export type GranteeType = "user" | "org" | "team";

/** What a grant confers. Two roles only (D-A2); `owner` is not a grant. */
export type ShareRole = "read" | "write";

/**
 * Revokes every live share on one project, on the caller's session, so that
 * saved-projects-store can do it inside the transaction that deletes the
 * project. Deleting a project must revoke its grants IN THE SAME TRANSACTION:
 * project_shares has no FK cascade and accessFor does not join saved_projects,
 * so a surviving live grant re-applies to any future project recreated under
 * the same (owner_id, id) — a ghost grant the new project's owner never made
 * (review flag on #652). Soft revoke, so the audit trail survives.
 */
export async function revokeSharesForProject(
  session: PlatformDbSession,
  ownerId: string,
  projectId: string,
): Promise<number> {
  return (
    await session.run(
      `
    UPDATE project_shares
       SET revoked_at = @revoked_at
     WHERE owner_id = @owner_id AND project_id = @project_id
       AND revoked_at IS NULL
  `,
      {
        owner_id: ownerId,
        project_id: projectId,
        revoked_at: new Date().toISOString(),
      },
    )
  ).changes;
}

/**
 * Soft-revokes every live grant made to one team. Returns the number revoked.
 *
 * Used by `teams-store.deleteTeamTx` so that deleting a team does not leave
 * its `project_shares` rows behind — they give nobody access once the team's
 * members are gone, but they clutter each owner's share list. Revoked inside
 * the team's own transaction and gated on the team row actually being deleted,
 * so an id that is not a team revokes nothing.
 */
export async function revokeSharesToTeam(
  session: PlatformDbSession,
  teamId: string,
): Promise<number> {
  return (
    await session.run(
      `
    UPDATE project_shares
       SET revoked_at = @revoked_at
     WHERE grantee_type = 'team'
       AND grantee_id = @team_id
       AND revoked_at IS NULL
  `,
      {
        team_id: teamId,
        revoked_at: new Date().toISOString(),
      },
    )
  ).changes;
}

export interface ProjectShare {
  ownerId: string;
  projectId: string;
  granteeType: GranteeType;
  granteeId: string;
  role: ShareRole;
  grantedBy: string;
  createdAt: string;
  revokedAt: string | null;
}

/** A live grant reaching the caller, with the project's real owner. */
export interface SharedProjectGrant {
  ownerId: string;
  projectId: string;
  role: ShareRole;
  granteeType: GranteeType;
  granteeId: string;
}

/** The caller's grantee identities: themselves, their orgs, their teams. */
export interface GranteeIdentity {
  userId: string;
  orgIds: readonly string[];
  teamIds: readonly string[];
}

/** Actor for an audited grant/revoke. When omitted, no audit row is written. */
export interface ShareAuditActor {
  readonly actorId: string;
  /**
   * When set, the write also checks, inside its own transaction, that the
   * actor holds this right on the project right now.
   */
  readonly requires?: "share" | "revokeShare";
}

/** The actor no longer holds the right the write needs. */
export class ShareNotPermittedError extends Error {
  constructor() {
    super("the actor may not change the shares of this project");
    this.name = "ShareNotPermittedError";
  }
}

/** A grant was asked for on a project that does not exist (any more). */
export class ShareProjectNotFoundError extends Error {
  constructor(
    readonly ownerId: string,
    readonly projectId: string,
  ) {
    super("cannot grant access to a project that does not exist");
    this.name = "ShareProjectNotFoundError";
  }
}

export interface ProjectSharesRepository {
  /**
   * Create or re-open a grant. Re-granting a revoked pair clears `revoked_at`
   * rather than inserting a duplicate — the PK is the (owner, project,
   * grantee) triple, so a share/revoke/re-share cycle is one row whose history
   * lives in `audit_log`.
   *
   * When `actor` is set, the upsert and its `share.grant` audit row commit in
   * one transaction; an audit failure rolls the grant back. That transaction
   * first re-reads the project: a grant on a project that does not exist is
   * refused with `ShareProjectNotFoundError` and nothing is written. Every
   * request path passes an actor. The form without one writes the grant
   * unconditionally and is for fixtures.
   */
  grant(
    input: {
      ownerId: string;
      projectId: string;
      granteeType: GranteeType;
      granteeId: string;
      role: ShareRole;
      grantedBy: string;
    },
    actor?: ShareAuditActor,
  ): Promise<void>;

  /**
   * Soft-revoke. Idempotent: revoking an already-revoked grant is a no-op.
   * When `actor` is set, the update and its `share.revoke` audit row commit
   * together, and the audit row is written only when a live grant actually
   * changed (`changes > 0`, same as team membership).
   */
  revoke(
    input: {
      ownerId: string;
      projectId: string;
      granteeType: GranteeType;
      granteeId: string;
    },
    actor?: ShareAuditActor,
  ): Promise<void>;

  /** Live grants on one project, for the owner's manage-shares view. */
  listForProject(ownerId: string, projectId: string): Promise<ProjectShare[]>;

  /**
   * The strongest live grant this caller holds on one project, or null.
   *
   * "Strongest" matters: a user may reach the same project through a direct
   * grant AND an org AND a team, and those roles can differ. Returning the
   * highest (write > read) is the only answer that does not depend on row
   * order — the alternative silently varies with insertion history.
   */
  accessFor(
    ownerId: string,
    projectId: string,
    identity: GranteeIdentity,
  ): Promise<ShareRole | null>;

  /**
   * Every live grant reaching this caller, across owners (shared-with-me).
   *
   * Overlapping grants on one project collapse to the strongest role
   * (write > read). Projects the caller already owns — personal tenant or
   * org membership — are excluded: those are owned, not shared.
   */
  selectSharedWith(
    identity: GranteeIdentity,
    /** Restrict to one project, so the query is bounded by it, not by the caller's share count. */
    projectId?: string,
  ): Promise<SharedProjectGrant[]>;
}

interface ShareRow {
  owner_id: string;
  project_id: string;
  grantee_type: string;
  grantee_id: string;
  role: string;
  granted_by: string;
  created_at: string;
  revoked_at: string | null;
}

function toShare(row: ShareRow): ProjectShare {
  return {
    ownerId: row.owner_id,
    projectId: row.project_id,
    granteeType: row.grantee_type as GranteeType,
    granteeId: row.grantee_id,
    role: row.role as ShareRole,
    grantedBy: row.granted_by,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

/**
 * SQLite has no array parameter, so the `IN (...)` lists are built from
 * placeholders sized to the caller's identity. The values are still bound, not
 * interpolated — only the placeholder COUNT is dynamic.
 */
function placeholders(n: number): string {
  return new Array(n).fill("?").join(", ");
}

type SharedGrantRow = {
  owner_id: string;
  project_id: string;
  role: string;
  grantee_type: string;
  grantee_id: string;
};

/**
 * One row per (owner, project). Callers pass rows already ordered write-first
 * so the first hit is the strongest grant; its grantee metadata is the one
 * returned when several grants contribute.
 */
function collapseToStrongest(rows: SharedGrantRow[]): SharedProjectGrant[] {
  const seen = new Set<string>();
  const out: SharedProjectGrant[] = [];
  for (const r of rows) {
    const key = `${r.owner_id}\0${r.project_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      ownerId: r.owner_id,
      projectId: r.project_id,
      role: r.role as ShareRole,
      granteeType: r.grantee_type as GranteeType,
      granteeId: r.grantee_id,
    });
  }
  return out;
}

export function createProjectSharesRepository(
  db: PlatformDb,
): ProjectSharesRepository {
  const upsert = `
    INSERT INTO project_shares
      (owner_id, project_id, grantee_type, grantee_id, role, granted_by, created_at, revoked_at)
    VALUES (@ownerId, @projectId, @granteeType, @granteeId, @role, @grantedBy, @createdAt, NULL)
    ON CONFLICT (owner_id, project_id, grantee_type, grantee_id) DO UPDATE SET
      role = excluded.role,
      granted_by = excluded.granted_by,
      revoked_at = NULL
  `;

  const revokeOne = `
    UPDATE project_shares SET revoked_at = @revokedAt
    WHERE owner_id = @ownerId AND project_id = @projectId
      AND grantee_type = @granteeType AND grantee_id = @granteeId
      AND revoked_at IS NULL
  `;

  const selectForProject =
    "SELECT * FROM project_shares WHERE owner_id = ? AND project_id = ? AND revoked_at IS NULL";

  async function grantNow(
    session: PlatformDbSession,
    input: {
      ownerId: string;
      projectId: string;
      granteeType: GranteeType;
      granteeId: string;
      role: ShareRole;
      grantedBy: string;
    },
  ): Promise<void> {
    await session.run(upsert, {
      ...input,
      createdAt: new Date().toISOString(),
    });
  }

  async function revokeNow(
    session: PlatformDbSession,
    input: {
      ownerId: string;
      projectId: string;
      granteeType: GranteeType;
      granteeId: string;
    },
  ): Promise<number> {
    return (
      await session.run(revokeOne, {
        ...input,
        revokedAt: new Date().toISOString(),
      })
    ).changes;
  }

  const projectExists =
    "SELECT 1 AS ok FROM saved_projects WHERE owner_id = ? AND id = ?";

  const requireRight = async (
    tx: PlatformDbSession,
    input: { ownerId: string; projectId: string },
    actorId: string,
    right: "share" | "revokeShare",
  ): Promise<void> => {
    const rights = await projectRightsInTx(
      tx,
      input.ownerId,
      input.projectId,
      actorId,
    );
    if (!rights || !rights.can[right]) throw new ShareNotPermittedError();
  };

  const grantAudited = (
    input: {
      ownerId: string;
      projectId: string;
      granteeType: GranteeType;
      granteeId: string;
      role: ShareRole;
      grantedBy: string;
    },
    actorId: string,
    requires?: "share" | "revokeShare",
  ): Promise<void> =>
    db.transaction(async (tx) => {
      // "The project exists" and "the grant is written" are decided together.
      // This read-then-write RELIES ON THE SEAM'S ISOLATION: it is correct
      // only because nothing can delete the project between the read and the
      // write (one connection today; SERIALIZABLE with retry on Postgres). On
      // a weaker isolation it needs a lock on the project row
      // (`SELECT … FOR KEY SHARE`).
      // A route that checked existence first and granted afterwards left a
      // window: a delete landing in between revoked nothing (there was no
      // grant yet) and the grant then went live on a project that was gone,
      // to re-apply to any project later created under the same id.
      const project = await tx.get<{ ok: number }>(projectExists, [
        input.ownerId,
        input.projectId,
      ]);
      if (!project) {
        throw new ShareProjectNotFoundError(input.ownerId, input.projectId);
      }
      if (requires) await requireRight(tx, input, actorId, requires);
      await grantNow(tx, input);
      await appendAudit(tx, {
        actorId,
        action: "share.grant",
        subjectOwnerId: input.ownerId,
        subjectId: input.projectId,
        granteeType: input.granteeType,
        granteeId: input.granteeId,
      });
    });

  const revokeAudited = (
    input: {
      ownerId: string;
      projectId: string;
      granteeType: GranteeType;
      granteeId: string;
    },
    actorId: string,
    requires?: "share" | "revokeShare",
  ): Promise<number> =>
    db.transaction(async (tx) => {
      if (requires) await requireRight(tx, input, actorId, requires);
      const changes = await revokeNow(tx, input);
      if (changes > 0)
        await appendAudit(tx, {
          actorId,
          action: "share.revoke",
          subjectOwnerId: input.ownerId,
          subjectId: input.projectId,
          granteeType: input.granteeType,
          granteeId: input.granteeId,
        });
      return changes;
    });

  return {
    async grant(input, actor) {
      if (actor) await grantAudited(input, actor.actorId, actor.requires);
      else await grantNow(db, input);
    },

    async revoke(input, actor) {
      if (actor) await revokeAudited(input, actor.actorId, actor.requires);
      else await revokeNow(db, input);
    },

    async listForProject(ownerId, projectId) {
      const rows = await db.all<ShareRow>(selectForProject, [
        ownerId,
        projectId,
      ]);
      return rows.map(toShare);
    },

    async accessFor(ownerId, projectId, identity) {
      const { userId, orgIds, teamIds } = identity;
      // `write` sorts before `read` alphabetically only by accident; order it
      // explicitly so the strongest grant wins regardless of collation.
      const sql = `
        SELECT role FROM project_shares
        WHERE owner_id = ? AND project_id = ? AND revoked_at IS NULL
          AND ( (grantee_type = 'user' AND grantee_id = ?)
             ${orgIds.length ? `OR (grantee_type = 'org' AND grantee_id IN (${placeholders(orgIds.length)}))` : ""}
             ${teamIds.length ? `OR (grantee_type = 'team' AND grantee_id IN (${placeholders(teamIds.length)}))` : ""} )
        ORDER BY CASE role WHEN 'write' THEN 0 ELSE 1 END
        LIMIT 1
      `;
      const row = await db.get<{ role: string }>(sql, [
        ownerId,
        projectId,
        userId,
        ...orgIds,
        ...teamIds,
      ]);
      return row ? (row.role as ShareRole) : null;
    },

    async selectSharedWith(identity, projectId) {
      const { userId, orgIds, teamIds } = identity;
      // Joined to saved_projects so a grant pointing at a deleted project does
      // not surface as a phantom entry in someone's shared list. Owned
      // projects (personal tenant or an org the caller is a member of) are
      // excluded so "shared with me" cannot understate an owner as read/write.
      // Write is ordered first so collapseToStrongest keeps the strongest
      // grant's role and its grantee metadata.
      const sql = `
        SELECT s.owner_id, s.project_id, s.role, s.grantee_type, s.grantee_id
        FROM project_shares s
        JOIN saved_projects p ON p.owner_id = s.owner_id AND p.id = s.project_id
        WHERE s.revoked_at IS NULL
          AND ( (s.grantee_type = 'user' AND s.grantee_id = ?)
             ${orgIds.length ? `OR (s.grantee_type = 'org' AND s.grantee_id IN (${placeholders(orgIds.length)}))` : ""}
             ${teamIds.length ? `OR (s.grantee_type = 'team' AND s.grantee_id IN (${placeholders(teamIds.length)}))` : ""} )
          AND s.owner_id != ?
          ${orgIds.length ? `AND s.owner_id NOT IN (${placeholders(orgIds.length)})` : ""}
          ${projectId !== undefined ? "AND s.project_id = ?" : ""}
        ORDER BY p.ord ASC, CASE s.role WHEN 'write' THEN 0 ELSE 1 END
      `;
      const rows = await db.all<SharedGrantRow>(sql, [
        userId,
        ...orgIds,
        ...teamIds,
        userId,
        ...orgIds,
        ...(projectId !== undefined ? [projectId] : []),
      ]);
      return collapseToStrongest(rows);
    },
  };
}
