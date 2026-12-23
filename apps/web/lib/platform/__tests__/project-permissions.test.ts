// @vitest-environment node
import { describe, it, vi, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";

vi.mock("next-auth/jwt", () => ({ getToken: vi.fn() }));

import { getToken } from "next-auth/jwt";
import { BACKENDS, openBackend } from "../../../test-support/platform-backends";
import type { Backend } from "../../../test-support/platform-backends";
import {
  resolveProjectAccess,
  type ProjectAccessReaders,
} from "../require-owner";
import type { SavedProject } from "@hexagen/shared";
import { ShareNotPermittedError } from "../project-shares-store";

function must<T>(
  r: { success: true; value: T } | { success: false; error: unknown },
): T {
  if (!r.success)
    throw new Error(`expected success, got ${JSON.stringify(r.error)}`);
  return r.value;
}

const ORG = "org-acme";
const PERSONAL = "user-personal";
const ORG_ADMIN = "user-founder";
const WS_ADMIN = "user-wsadmin";
const CREATOR = "user-creator";
const OTHER = "user-other";
const REMOVED = "user-removed";
const WRITE_SHARE = "user-write-share";
const READ_SHARE = "user-read-share";
const OUTSIDER = "user-outsider";

const P_ORG = "11111111-1111-4111-8111-111111111111";
const P_ORG_NO_CREATOR = "22222222-2222-4222-8222-222222222222";
const P_REMOVED = "33333333-3333-4333-8333-333333333333";
const P_PERSONAL = "44444444-4444-4444-8444-444444444444";

function project(id: string): SavedProject {
  return { id, name: `n-${id}`, createdAt: 1, updatedAt: 1 } as SavedProject;
}

function readersOf(backend: Backend): ProjectAccessReaders {
  return {
    memberRole: (orgId, userId) => backend.store.orgs.memberRole(orgId, userId),
    listOrgIdsForUser: (userId) => backend.store.orgs.listOrgIdsForUser(userId),
    listTeamIdsForUser: (userId) =>
      backend.store.teams.listTeamIdsForUser(userId),
    accessFor: (ownerId, projectId, identity) =>
      backend.store.shares.accessFor(ownerId, projectId, identity),
    projectCreator: (ownerId, projectId) =>
      backend.store.projectsFor(ownerId).getCreator(projectId),
  };
}

async function seed(backend: Backend): Promise<void> {
  const { orgs, shares } = backend.store;
  await orgs.createOrgWithOwner(
    { id: ORG, slug: "acme", name: "Acme", createdBy: ORG_ADMIN },
    { actorId: ORG_ADMIN },
  );
  await orgs.addMember(ORG, WS_ADMIN, "workspace_admin");
  await orgs.addMember(ORG, CREATOR, "member");
  await orgs.addMember(ORG, OTHER, "member");
  await orgs.addMember(ORG, REMOVED, "member");

  must(
    await backend.store
      .projectsFor(ORG)
      .createProjectRecord(project(P_ORG), CREATOR),
  );
  must(
    await backend.store
      .projectsFor(ORG)
      .createProjectRecord(project(P_ORG_NO_CREATOR)),
  );
  must(
    await backend.store
      .projectsFor(ORG)
      .createProjectRecord(project(P_REMOVED), REMOVED),
  );
  await orgs.removeMember(ORG, REMOVED);
  must(
    await backend.store
      .projectsFor(PERSONAL)
      .createProjectRecord(project(P_PERSONAL), PERSONAL),
  );

  for (const [owner, id] of [
    [ORG, P_ORG],
    [ORG, P_ORG_NO_CREATOR],
    [ORG, P_REMOVED],
    [PERSONAL, P_PERSONAL],
  ] as const) {
    for (const [who, role] of [
      [WRITE_SHARE, "write"],
      [READ_SHARE, "read"],
    ] as const) {
      await shares.grant({
        ownerId: owner,
        projectId: id,
        granteeType: "user",
        granteeId: who,
        role,
        grantedBy: owner === PERSONAL ? PERSONAL : ORG_ADMIN,
      });
    }
  }
}

function signedInAs(sub: string): void {
  vi.mocked(getToken).mockResolvedValue({ sub } as never);
}

/** write, delete, share, revokeShare — or "refused" when the caller may not read. */
type Row = readonly [boolean, boolean, boolean, boolean] | "refused";
const T = true;
const F = false;

const ORG_WITH_CREATOR: Record<string, Row> = {
  [CREATOR]: [T, T, T, T],
  [OTHER]: [T, F, F, F],
  [WS_ADMIN]: [T, T, F, T],
  [ORG_ADMIN]: [T, T, F, T],
  [WRITE_SHARE]: [T, F, F, F],
  [READ_SHARE]: [F, F, F, F],
  [OUTSIDER]: "refused",
  [REMOVED]: "refused",
};

const ORG_NO_CREATOR: Record<string, Row> = {
  [CREATOR]: [T, F, F, F],
  [OTHER]: [T, F, F, F],
  [WS_ADMIN]: [T, T, F, T],
  [ORG_ADMIN]: [T, T, F, T],
  [WRITE_SHARE]: [T, F, F, F],
  [READ_SHARE]: [F, F, F, F],
  [OUTSIDER]: "refused",
  [REMOVED]: "refused",
};

// The creator left the organisation: the column still names them, and that
// gives them nothing; the administrators manage the project.
const ORG_REMOVED_CREATOR: Record<string, Row> = {
  ...ORG_NO_CREATOR,
};

const PERSONAL_TABLE: Record<string, Row> = {
  [PERSONAL]: [T, T, T, T],
  [WRITE_SHARE]: [T, F, F, F],
  [READ_SHARE]: [F, F, F, F],
  [OUTSIDER]: "refused",
  [CREATOR]: "refused",
  [OTHER]: "refused",
  [WS_ADMIN]: "refused",
  [ORG_ADMIN]: "refused",
  [REMOVED]: "refused",
};

const CASES: ReadonlyArray<{
  title: string;
  owner: string;
  id: string;
  table: Record<string, Row>;
}> = [
  {
    title: "org project with a creator",
    owner: ORG,
    id: P_ORG,
    table: ORG_WITH_CREATOR,
  },
  {
    title: "org project without a creator",
    owner: ORG,
    id: P_ORG_NO_CREATOR,
    table: ORG_NO_CREATOR,
  },
  {
    title: "org project whose creator was removed",
    owner: ORG,
    id: P_REMOVED,
    table: ORG_REMOVED_CREATOR,
  },
  {
    title: "personal project",
    owner: PERSONAL,
    id: P_PERSONAL,
    table: PERSONAL_TABLE,
  },
];

describe.each(BACKENDS)(
  "what each person may do with a project (%s)",
  (kind) => {
    beforeEach(() => {
      vi.mocked(getToken).mockReset();
    });

    for (const c of CASES) {
      it(`${c.title}: read, write, delete, share and take back`, async () => {
        const backend = await openBackend(kind);
        try {
          await seed(backend);
          for (const [actor, expected] of Object.entries(c.table)) {
            signedInAs(actor);
            const r = await resolveProjectAccess(
              new NextRequest(
                `http://localhost/api/tenants/${c.owner}/projects/${c.id}`,
              ),
              c.owner,
              c.id,
              readersOf(backend),
            );
            if (expected === "refused") {
              assert.equal(r.ok, false, `${actor} is refused`);
              if (!r.ok) assert.equal(r.response.status, 403);
              continue;
            }
            assert.equal(r.ok, true, `${actor} may read`);
            if (!r.ok) continue;
            assert.deepEqual(
              [r.can.write, r.can.delete, r.can.share, r.can.revokeShare],
              [...expected],
              `${actor}: write, delete, share, take back`,
            );
          }
        } finally {
          await backend.close();
        }
      });
    }

    it("the creator is read from the column, not from the stored payload", async () => {
      const backend = await openBackend(kind);
      try {
        await seed(backend);
        // A payload that claims OTHER made the project changes nothing.
        must(
          await backend.store.projectsFor(ORG).createProjectRecord({
            ...project("55555555-5555-4555-8555-555555555555"),
            createdBy: OTHER,
            created_by: OTHER,
          } as SavedProject),
        );
        signedInAs(OTHER);
        const r = await resolveProjectAccess(
          new NextRequest("http://localhost/x"),
          ORG,
          "55555555-5555-4555-8555-555555555555",
          readersOf(backend),
        );
        assert.equal(r.ok, true);
        if (r.ok) assert.equal(r.can.delete, false);
      } finally {
        await backend.close();
      }
    });

    it("the store's own delete applies the same rule and writes one audit row", async () => {
      const backend = await openBackend(kind);
      try {
        await seed(backend);
        const store = backend.store.projectsFor(ORG);
        const audit = () =>
          backend.store.audit.countFor("project.delete", P_ORG);

        assert.equal(
          (await store.deleteProjectAs(P_ORG, OTHER)).kind,
          "refused",
        );
        assert.equal(
          (await store.deleteProjectAs(P_ORG, OUTSIDER)).kind,
          "refused",
        );
        assert.equal(
          (await store.deleteProjectAs(P_ORG, READ_SHARE)).kind,
          "refused",
        );
        assert.equal(await audit(), 0, "a refused delete writes no row");
        assert.ok(
          must(await store.getProject(P_ORG)),
          "the project is still there",
        );

        assert.equal(
          (await store.deleteProjectAs(P_ORG, CREATOR)).kind,
          "deleted",
        );
        assert.equal(await audit(), 1, "a delete writes one row");
        assert.equal(must(await store.getProject(P_ORG)), null);
        // Shares end with the project.
        const shares = await backend.store.shares.listForProject(ORG, P_ORG);
        assert.equal(shares.length, 0);
        assert.equal(
          (await store.deleteProjectAs(P_ORG, CREATOR)).kind,
          "missing",
        );
        assert.equal(await audit(), 1, "deleting again writes nothing");
      } finally {
        await backend.close();
      }
    });

    it("a role removed a moment ago does not count at delete time", async () => {
      const backend = await openBackend(kind);
      try {
        await seed(backend);
        const store = backend.store.projectsFor(ORG);
        await backend.store.orgs.removeMember(ORG, WS_ADMIN);
        assert.equal(
          (await store.deleteProjectAs(P_ORG, WS_ADMIN)).kind,
          "refused",
        );
        assert.equal(
          (await store.deleteProjectAs(P_ORG, ORG_ADMIN)).kind,
          "deleted",
        );
      } finally {
        await backend.close();
      }
    });

    it("a creator whose role became unknown cannot delete", async () => {
      const backend = await openBackend(kind);
      try {
        await seed(backend);
        const store = backend.store.projectsFor(ORG);
        try {
          await backend.db.run(
            "UPDATE org_members SET role = 'bogus' WHERE org_id = ? AND user_id = ?",
            [ORG, CREATOR],
          );
        } catch {
          // The schema refuses an unknown role outright: nothing to resolve.
        }
        assert.equal(
          (await store.deleteProjectAs(P_ORG, CREATOR)).kind,
          "refused",
        );
        assert.ok(must(await store.getProject(P_ORG)));
      } finally {
        await backend.close();
      }
    });

    it("a creator removed before the share is written cannot grant", async () => {
      const backend = await openBackend(kind);
      try {
        await seed(backend);
        await backend.store.orgs.removeMember(ORG, CREATOR);
        await assert.rejects(
          backend.store.shares.grant(
            {
              ownerId: ORG,
              projectId: P_ORG,
              granteeType: "user",
              granteeId: OUTSIDER,
              role: "read",
              grantedBy: CREATOR,
            },
            { actorId: CREATOR, requires: "share" },
          ),
          ShareNotPermittedError,
        );
        const live = await backend.store.shares.listForProject(ORG, P_ORG);
        assert.equal(
          live.some((x) => x.granteeId === OUTSIDER),
          false,
        );
        assert.equal(
          await backend.store.audit.countFor("share.grant", P_ORG),
          0,
        );
      } finally {
        await backend.close();
      }
    });

    it("an admin removed before the take-back is written cannot revoke", async () => {
      const backend = await openBackend(kind);
      try {
        await seed(backend);
        await backend.store.orgs.removeMember(ORG, WS_ADMIN);
        const input = {
          ownerId: ORG,
          projectId: P_ORG,
          granteeType: "user" as const,
          granteeId: READ_SHARE,
        };
        await assert.rejects(
          backend.store.shares.revoke(input, {
            actorId: WS_ADMIN,
            requires: "revokeShare",
          }),
          ShareNotPermittedError,
        );
        const live = await backend.store.shares.listForProject(ORG, P_ORG);
        assert.equal(
          live.some((x) => x.granteeId === READ_SHARE),
          true,
        );
        await backend.store.shares.revoke(input, {
          actorId: ORG_ADMIN,
          requires: "revokeShare",
        });
        const after = await backend.store.shares.listForProject(ORG, P_ORG);
        assert.equal(
          after.some((x) => x.granteeId === READ_SHARE),
          false,
        );
      } finally {
        await backend.close();
      }
    });

    it("the creator may grant and another member may not, inside the write", async () => {
      const backend = await openBackend(kind);
      try {
        await seed(backend);
        const input = {
          ownerId: ORG,
          projectId: P_ORG,
          granteeType: "user" as const,
          granteeId: OUTSIDER,
          role: "read" as const,
          grantedBy: CREATOR,
        };
        await assert.rejects(
          backend.store.shares.grant(input, {
            actorId: OTHER,
            requires: "share",
          }),
          ShareNotPermittedError,
        );
        await backend.store.shares.grant(input, {
          actorId: CREATOR,
          requires: "share",
        });
        assert.equal(
          await backend.store.audit.countFor("share.grant", P_ORG),
          1,
        );
      } finally {
        await backend.close();
      }
    });
  },
);
