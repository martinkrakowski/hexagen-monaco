import type { PlatformDbSession } from "./db";
import type { OrgRole } from "./orgs-store";
import { NO_ACCESS, projectCan, type ProjectCan } from "./project-access";

/**
 * The caller's rights on one project, read on the session that is about to
 * write. The role comes from the same query `memberRole` uses (a known role,
 * and a membership row that belongs to an organisation), and the creator from
 * the `created_by` column, so a role removed or changed a moment ago does not
 * count. `null` when the project does not exist.
 */
const SELECT_CREATOR =
  "SELECT name, created_by FROM saved_projects WHERE owner_id = ? AND id = ?";
const SELECT_ROLE = `
  SELECT m.role FROM org_members m
   INNER JOIN orgs o ON o.id = m.org_id
   WHERE m.org_id = ? AND m.user_id = ?
     AND m.role IN ('owner', 'workspace_admin', 'member')
`;

export async function projectRightsInTx(
  tx: PlatformDbSession,
  ownerId: string,
  projectId: string,
  actorId: string,
): Promise<{ name: string; can: ProjectCan } | null> {
  const row = await tx.get<{ name: string; created_by: string | null }>(
    SELECT_CREATOR,
    [ownerId, projectId],
  );
  if (!row) return null;
  if (actorId === ownerId) {
    return { name: row.name, can: projectCan({ kind: "personal-owner" }) };
  }
  const member = await tx.get<{ role: OrgRole }>(SELECT_ROLE, [
    ownerId,
    actorId,
  ]);
  if (!member) return { name: row.name, can: { ...NO_ACCESS } };
  return {
    name: row.name,
    can: projectCan({
      kind: "org-member",
      orgRole: member.role,
      actorId,
      creatorId: row.created_by,
    }),
  };
}
