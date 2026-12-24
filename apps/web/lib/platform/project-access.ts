import type { OrgRole } from "./orgs-store";
import type { ShareRole } from "./project-shares-store";

/** What one caller may do with one project. The single answer; callers read it. */
export interface ProjectCan {
  write: boolean;
  delete: boolean;
  share: boolean;
  revokeShare: boolean;
  /** Insert a project row under this owner (not a share's right). */
  create: boolean;
}

export const NO_ACCESS: ProjectCan = {
  write: false,
  delete: false,
  share: false,
  revokeShare: false,
  create: false,
};

export const FULL_ACCESS: ProjectCan = {
  write: true,
  delete: true,
  share: true,
  revokeShare: true,
  create: true,
};

/**
 * The permission table, in one place.
 *
 * - personal project: its owner does everything.
 * - organisation project, for a current member: every member opens and edits;
 *   the creator deletes and shares; workspace and organisation admins delete
 *   and take shares back; nobody but the creator makes a new share. A project
 *   with no recorded creator has no creator rights to give.
 * - a share gives its role's read or write and nothing more.
 *
 * `creatorId` comes from the `saved_projects.created_by` column and from
 * nowhere else; a caller that is no longer a member passes `orgRole: null` and
 * is never the creator in this sense.
 */
export type ProjectActor =
  | { kind: "personal-owner" }
  | {
      kind: "org-member";
      orgRole: OrgRole;
      actorId: string;
      creatorId: string | null;
    }
  | { kind: "grant"; role: ShareRole };

export function projectCan(actor: ProjectActor): ProjectCan {
  switch (actor.kind) {
    case "personal-owner":
      return { ...FULL_ACCESS };
    case "grant":
      return { ...NO_ACCESS, write: actor.role === "write" };
    case "org-member": {
      const isCreator =
        actor.creatorId !== null && actor.creatorId === actor.actorId;
      const isAdmin =
        actor.orgRole === "owner" || actor.orgRole === "workspace_admin";
      return {
        write: true,
        create: true,
        delete: isCreator || isAdmin,
        share: isCreator,
        revokeShare: isCreator || isAdmin,
      };
    }
  }
}
