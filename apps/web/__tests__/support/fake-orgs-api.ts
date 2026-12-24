// Stands in for the organisation routes: same statuses and messages.
import type { OrgRole } from "../../lib/platform";

export interface FakeMember {
  userId: string;
  login: string;
  role: OrgRole;
  createdAt: string;
}

export interface FakeOrg {
  id: string;
  slug: string;
  name: string;
  projects: number;
  members: FakeMember[];
  invites: { githubLogin: string; role: OrgRole; expiresAt: string }[];
}

export const ME = { userId: "user-me", login: "me" };

export const fakeMember = (login: string, role: OrgRole): FakeMember => ({
  userId: login === ME.login ? ME.userId : `user-${login}`,
  login,
  role,
  createdAt: "2026-01-15T12:00:00.000Z",
});

export const fakeOrg = (
  id: string,
  name: string,
  members: FakeMember[],
  projects = 0,
): FakeOrg => ({ id, slug: id, name, projects, members, invites: [] });

const LAST_OWNER =
  "This org would be left with no owner. Promote another owner first.";

export function createFakeOrgsApi(orgs: FakeOrg[]) {
  const refuse = (status: number, message: string, extra = {}) => ({
    status,
    body: { message, ...extra },
  });

  return function handle(
    method: string,
    path: string,
    payload?: unknown,
  ): { status: number; body?: unknown } {
    const body = (payload ?? {}) as Record<string, string>;
    const [, , orgId, section, key] = path.split("/").filter(Boolean);
    const mine = () =>
      orgs.filter((o) => o.members.some((m) => m.userId === ME.userId));

    if (!orgId) {
      if (method === "POST") {
        const org = fakeOrg(body.slug, body.name, [
          fakeMember(ME.login, "owner"),
        ]);
        orgs.push(org);
        return { status: 201, body: { org } };
      }
      return {
        status: 200,
        body: {
          orgs: mine().map((o) => ({
            id: o.id,
            slug: o.slug,
            name: o.name,
            role: o.members.find((m) => m.userId === ME.userId)?.role,
          })),
        },
      };
    }

    const org = mine().find((o) => o.id === orgId);
    if (!org) return refuse(403, "You are not a member of this org.");
    const lastOwner = (userId: string) =>
      org.members.filter((m) => m.role === "owner").length === 1 &&
      org.members.some((m) => m.userId === userId && m.role === "owner");

    if (!section) {
      if (org.projects > 0) {
        return refuse(409, "This org still owns projects.", {
          projectCount: org.projects,
        });
      }
      orgs.splice(orgs.indexOf(org), 1);
      return { status: 204 };
    }
    if (section === "invites") {
      org.invites = org.invites.filter(
        (i) => i.githubLogin !== decodeURIComponent(key),
      );
      return { status: 204 };
    }
    if (!key) {
      if (method === "GET") {
        return {
          status: 200,
          body: { members: org.members, pendingInvites: org.invites },
        };
      }
      if (org.members.some((m) => m.login === body.githubLogin)) {
        return refuse(409, "That person is already a member of this org.");
      }
      const invite = {
        githubLogin: body.githubLogin,
        role: body.role as OrgRole,
        expiresAt: "2027-01-15T12:00:00.000Z",
      };
      org.invites.push(invite);
      return { status: 202, body: { invite } };
    }
    if (lastOwner(key) && body.role !== "owner") {
      return refuse(409, LAST_OWNER);
    }
    if (method === "DELETE") {
      org.members = org.members.filter((m) => m.userId !== key);
      return { status: 204 };
    }
    const member = org.members.find((m) => m.userId === key);
    if (!member) return refuse(404, "No such member");
    member.role = body.role as OrgRole;
    return { status: 200, body: { member } };
  };
}
