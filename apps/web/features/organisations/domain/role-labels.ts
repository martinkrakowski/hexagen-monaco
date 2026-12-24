import type { OrgRole } from "../../../lib/platform";

/** What each stored role is called on screen. */
export const ORG_ROLE_LABELS: Record<OrgRole, string> = {
  owner: "Organisation admin",
  workspace_admin: "Workspace admin",
  member: "Member",
};
