// @vitest-environment node
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { SavedProject } from "@hexagen/shared";

vi.mock("next-auth/jwt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-auth/jwt")>()),
  getToken: vi.fn(),
}));

import { getToken } from "next-auth/jwt";
import { GET as TENANT_LIST } from "../[ownerId]/projects/route";
import {
  DELETE as TENANT_DELETE,
  GET as TENANT_GET,
  PUT as TENANT_PUT,
} from "../[ownerId]/projects/[projectId]/route";
import {
  GET as SHARES_GET,
  POST as SHARES_POST,
} from "../[ownerId]/projects/[projectId]/shares/route";
import { DELETE as SHARE_DELETE } from "../[ownerId]/projects/[projectId]/shares/[granteeType]/[granteeId]/route";
import { PUT as ALIAS_BULK_PUT } from "../../projects/route";
import { closePlatformStore, getPlatformStore } from "../../../../lib/platform";
import { openPlatformDb } from "../../../../lib/platform/platform-db";
import { createTestPgDb } from "../../../../test-support/pg-test-db";
import type { PlatformDb } from "../../../../lib/platform/db";

/**
 * Who may delete and share an organisation project, through the real routes
 * and the real store, on SQLite and on Postgres (the route reads the store
 * from `DATABASE_URL` when it is set).
 */

const ORG = "org-acme";
const PERSONAL = "user-personal";
const FOUNDER = "user-founder";
const WS_ADMIN = "user-wsadmin";
const CREATOR = "user-creator";
const OTHER = "user-other";
const OUTSIDER = "user-outsider";
const READER = "user-reader";
const WRITER = "user-writer";
const REMOVED = "user-removed";
const UNKNOWN = "user-unknown-role";

function sample(id: string, name = `project ${id.slice(0, 4)}`): SavedProject {
  return {
    id,
    name,
    schemaVersion: 4,
    createdAt: 1,
    updatedAt: 1,
    formState: {},
    manifestYaml: "system: x\nbounded_contexts: []\n",
  } as SavedProject;
}

const signedInAs = (sub: string) =>
  vi.mocked(getToken).mockResolvedValue({ sub } as never);

const itemUrl = (owner: string, id: string) =>
  `http://localhost/api/tenants/${owner}/projects/${id}`;
const params = (owner: string, id: string) => ({
  params: Promise.resolve({ ownerId: owner, projectId: id }),
});
// The write budget is keyed by client address; each request here gets its own
// so the many calls of a table do not exhaust one.
let hits = 0;
function mk(url: string, init: RequestInit = {}): NextRequest {
  hits += 1;
  const headers = new Headers(init.headers);
  headers.set("x-forwarded-for", `10.${(hits >> 8) & 255}.${hits & 255}.1`);
  return new NextRequest(url, { ...init, headers } as never);
}
const JSON_HEADERS = { "content-type": "application/json" };

const get = (as: string, owner: string, id: string) => {
  signedInAs(as);
  return TENANT_GET(mk(itemUrl(owner, id)), params(owner, id));
};
const put = (as: string, owner: string, id: string, name = "edited") => {
  signedInAs(as);
  return TENANT_PUT(
    mk(itemUrl(owner, id), {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify(sample(id, name)),
    }),
    params(owner, id),
  );
};
const del = (as: string, owner: string, id: string) => {
  signedInAs(as);
  return TENANT_DELETE(
    mk(itemUrl(owner, id), { method: "DELETE" }),
    params(owner, id),
  );
};
const post = (as: string, owner: string, id: string, grantee: string) => {
  signedInAs(as);
  return SHARES_POST(
    mk(`${itemUrl(owner, id)}/shares`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ grantee, role: "read" }),
    }),
    params(owner, id),
  );
};
const listShares = (as: string, owner: string, id: string) => {
  signedInAs(as);
  return SHARES_GET(mk(`${itemUrl(owner, id)}/shares`), params(owner, id));
};
const revoke = (as: string, owner: string, id: string, userId: string) => {
  signedInAs(as);
  return SHARE_DELETE(
    mk(`${itemUrl(owner, id)}/shares/user/${userId}`, {
      method: "DELETE",
    }),
    {
      params: Promise.resolve({
        ownerId: owner,
        projectId: id,
        granteeType: "user",
        granteeId: userId,
      }),
    },
  );
};

const BACKEND_KINDS = ["sqlite", "postgres"] as const;

describe.each(BACKEND_KINDS)(
  "who may delete and share an organisation project (%s)",
  (kind) => {
    let dbPath = "";
    let pg: PlatformDb | null = null;
    let dropPg: (() => Promise<void>) | null = null;

    async function q(
      sql: string,
      args: (string | number | null)[] = [],
    ): Promise<Record<string, unknown>[]> {
      if (pg) return pg.all<Record<string, unknown>>(sql, args);
      const db = openPlatformDb(dbPath);
      try {
        return db.prepare(sql).all(...args) as Record<string, unknown>[];
      } finally {
        db.close();
      }
    }
    async function exec(
      sql: string,
      args: (string | number | null)[] = [],
    ): Promise<void> {
      if (pg) {
        await pg.run(sql, args);
        return;
      }
      const db = openPlatformDb(dbPath);
      try {
        db.prepare(sql).run(...args);
      } finally {
        db.close();
      }
    }

    const auditDeletes = () =>
      q(
        "SELECT subject_id, actor_id FROM audit_log WHERE action = 'project.delete'",
      );
    const liveShares = async (id: string) =>
      (
        await q(
          "SELECT 1 AS x FROM project_shares WHERE project_id = ? AND revoked_at IS NULL",
          [id],
        )
      ).length;
    const exists = async (owner: string, id: string) =>
      (
        await q(
          "SELECT 1 AS x FROM saved_projects WHERE owner_id = ? AND id = ?",
          [owner, id],
        )
      ).length === 1;

    /** A new project under `owner` with the given recorded creator and two shares. */
    async function fresh(
      owner: string,
      creator: string | null,
    ): Promise<string> {
      const id = randomUUID();
      const store = getPlatformStore();
      const made = await store
        .projectsFor(owner)
        .createProjectRecord(sample(id), creator ?? undefined);
      assert.equal(made.success, true);
      for (const [who, role] of [
        [WRITER, "write"],
        [READER, "read"],
      ] as const) {
        await store.shares.grant({
          ownerId: owner,
          projectId: id,
          granteeType: "user",
          granteeId: who,
          role,
          grantedBy: FOUNDER,
        });
      }
      return id;
    }

    async function seed() {
      const store = getPlatformStore();
      await store.orgs.createOrgWithOwner(
        { id: ORG, slug: "acme", name: "Acme", createdBy: FOUNDER },
        { actorId: FOUNDER },
      );
      await store.orgs.addMember(ORG, WS_ADMIN, "workspace_admin");
      await store.orgs.addMember(ORG, CREATOR, "member");
      await store.orgs.addMember(ORG, OTHER, "member");
      await store.orgs.addMember(ORG, UNKNOWN, "member");
      await exec(
        "UPDATE org_members SET role = 'bogus' WHERE org_id = ? AND user_id = ?",
        [ORG, UNKNOWN],
      );
      for (const [id, login] of [
        [READER, "reader"],
        [OUTSIDER, "outsider"],
      ]) {
        await exec(
          "INSERT INTO users (id, name, email, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
          [id, login, `${login}@example.test`, new Date().toISOString()],
        );
        await store.auth.setGithubLogin(id, login);
      }
    }

    beforeEach(async () => {
      await closePlatformStore();
      vi.mocked(getToken).mockReset();
      if (kind === "sqlite") {
        dbPath = join(mkdtempSync(join(tmpdir(), "hx-perm-route-")), "p.db");
        vi.stubEnv("PLATFORM_DB_PATH", dbPath);
        vi.stubEnv("DATABASE_URL", "");
      } else {
        const made = await createTestPgDb();
        pg = made.db;
        dropPg = made.drop;
        vi.stubEnv("DATABASE_URL", made.url);
      }
      await seed();
    });
    afterEach(async () => {
      await closePlatformStore();
      vi.unstubAllEnvs();
      if (dropPg) await dropPg();
      pg = null;
      dropPg = null;
    });

    it("another member is refused with a clear text and the project stays", async () => {
      const id = await fresh(ORG, CREATOR);
      const res = await del(OTHER, ORG, id);
      assert.equal(res.status, 403);
      const body = (await res.json()) as { message: string };
      assert.match(body.message, /creator|admin/i);
      assert.equal(await exists(ORG, id), true);
      assert.equal((await auditDeletes()).length, 0);
    });

    it("an outsider gets the uniform answer, not the clear text", async () => {
      const id = await fresh(ORG, CREATOR);
      const res = await del(OUTSIDER, ORG, id);
      assert.equal(res.status, 403);
      const body = (await res.json()) as { message: string };
      assert.equal(body.message, "You do not have access to this project");
      assert.equal(await exists(ORG, id), true);
    });

    it("a person with a write share may edit but not delete", async () => {
      const id = await fresh(ORG, CREATOR);
      const edited = await put(WRITER, ORG, id, "edited by a writer");
      assert.equal(edited.status, 200);
      const stored = await getPlatformStore().projectsFor(ORG).getProject(id);
      assert.equal(
        stored.success && stored.value?.name,
        "edited by a writer",
        "the edit was stored",
      );
      const res = await del(WRITER, ORG, id);
      assert.equal(res.status, 403);
      assert.equal(await exists(ORG, id), true);
      // A read share may not edit.
      assert.equal((await put(READER, ORG, id)).status, 403);
    });

    it("the creator and both kinds of admin delete a project with a creator", async () => {
      for (const who of [CREATOR, WS_ADMIN, FOUNDER]) {
        const id = await fresh(ORG, CREATOR);
        assert.equal((await del(who, ORG, id)).status, 200, who);
        assert.equal(await exists(ORG, id), false, who);
      }
      assert.equal((await auditDeletes()).length, 3);
    });

    it("both kinds of admin delete a project with no recorded creator", async () => {
      for (const who of [WS_ADMIN, FOUNDER]) {
        const id = await fresh(ORG, null);
        assert.equal((await del(who, ORG, id)).status, 200, who);
        assert.equal(await exists(ORG, id), false, who);
      }
    });

    it("a project with no recorded creator is deleted only by an admin", async () => {
      const id = await fresh(ORG, null);
      assert.equal((await del(CREATOR, ORG, id)).status, 403);
      assert.equal((await del(OTHER, ORG, id)).status, 403);
      assert.equal(await exists(ORG, id), true);
      assert.equal((await del(WS_ADMIN, ORG, id)).status, 200);
    });

    it("a delete writes one audit row, a refused delete none", async () => {
      const id = await fresh(ORG, CREATOR);
      await del(OTHER, ORG, id);
      assert.equal((await auditDeletes()).length, 0);
      await del(CREATOR, ORG, id);
      const rows = await auditDeletes();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.subject_id, id);
      assert.equal(rows[0]?.actor_id, CREATOR);
      const detail = await q(
        "SELECT subject_owner_id, detail FROM audit_log WHERE action = 'project.delete'",
      );
      assert.equal(detail[0]?.subject_owner_id, ORG);
      assert.match(String(detail[0]?.detail), /project /);
    });

    it("deleting a project ends its shares", async () => {
      const id = await fresh(ORG, CREATOR);
      assert.equal((await post(CREATOR, ORG, id, "@outsider")).status, 200);
      assert.equal(await liveShares(id), 3);
      assert.equal((await del(CREATOR, ORG, id)).status, 200);
      assert.equal(await liveShares(id), 0);
    });

    it("a member cannot delete by leaving a project out of a bulk save", async () => {
      const id = await fresh(ORG, CREATOR);
      signedInAs(OTHER);
      const res = await ALIAS_BULK_PUT(
        mk("http://localhost/api/projects", {
          method: "PUT",
          headers: JSON_HEADERS,
          body: JSON.stringify({ projects: [] }),
        }),
      );
      assert.equal(res.status, 200);
      assert.equal(await exists(ORG, id), true);
    });

    it("only the creator makes a new share", async () => {
      const id = await fresh(ORG, CREATOR);
      const before = await liveShares(id);
      for (const who of [OTHER, WS_ADMIN, FOUNDER]) {
        assert.equal((await post(who, ORG, id, "@outsider")).status, 403, who);
      }
      assert.equal(await liveShares(id), before);
      assert.equal((await post(CREATOR, ORG, id, "@outsider")).status, 200);
      assert.equal(await liveShares(id), before + 1);
    });

    it("admins and the creator take a share back; another member may not", async () => {
      const id = await fresh(ORG, CREATOR);
      assert.equal((await revoke(OTHER, ORG, id, READER)).status, 403);
      assert.equal(await liveShares(id), 2);
      assert.equal((await revoke(WS_ADMIN, ORG, id, READER)).status, 200);
      assert.equal(await liveShares(id), 1);
      assert.equal((await revoke(FOUNDER, ORG, id, WRITER)).status, 200);
      assert.equal(await liveShares(id), 0);
      await post(CREATOR, ORG, id, "@outsider");
      assert.equal((await revoke(CREATOR, ORG, id, OUTSIDER)).status, 200);
    });

    it("the share list is for those who may share or take back", async () => {
      const id = await fresh(ORG, CREATOR);
      for (const who of [CREATOR, WS_ADMIN, FOUNDER]) {
        assert.equal((await listShares(who, ORG, id)).status, 200, who);
      }
      assert.equal((await listShares(OTHER, ORG, id)).status, 403);
    });

    it("the list answer carries what the caller may do with each project", async () => {
      const withCreator = await fresh(ORG, CREATOR);
      const noCreator = await fresh(ORG, null);
      const asCan = async (who: string) => {
        signedInAs(who);
        const res = await TENANT_LIST(
          mk(`http://localhost/api/tenants/${ORG}/projects`),
          { params: Promise.resolve({ ownerId: ORG }) },
        );
        assert.equal(res.status, 200);
        return (
          (await res.json()) as { can: Record<string, Record<string, boolean>> }
        ).can;
      };
      const creator = await asCan(CREATOR);
      assert.deepEqual(creator[withCreator], {
        write: true,
        create: true,
        delete: true,
        share: true,
        revokeShare: true,
      });
      assert.equal(creator[noCreator]?.delete, false);
      const member = await asCan(OTHER);
      assert.equal(member[withCreator]?.delete, false);
      assert.equal(member[withCreator]?.write, true);
      const admin = await asCan(WS_ADMIN);
      assert.equal(admin[withCreator]?.delete, true);
      assert.equal(admin[withCreator]?.share, false);
      assert.equal(admin[withCreator]?.revokeShare, true);
    });

    // The whole table, through the routes: write, delete, share, take back.
    type Row = readonly [boolean, boolean, boolean, boolean] | "refused";
    const T = true;
    const F = false;
    const withCreator: Record<string, Row> = {
      [CREATOR]: [T, T, T, T],
      [OTHER]: [T, F, F, F],
      [WS_ADMIN]: [T, T, F, T],
      [FOUNDER]: [T, T, F, T],
      [WRITER]: [T, F, F, F],
      [READER]: [F, F, F, F],
      [OUTSIDER]: "refused",
      [REMOVED]: "refused",
      [UNKNOWN]: "refused",
    };
    const noCreator: Record<string, Row> = {
      ...withCreator,
      [CREATOR]: [T, F, F, F],
    };
    const personal: Record<string, Row> = {
      [PERSONAL]: [T, T, T, T],
      [WRITER]: [T, F, F, F],
      [READER]: [F, F, F, F],
      [OUTSIDER]: "refused",
      [CREATOR]: "refused",
      [OTHER]: "refused",
      [WS_ADMIN]: "refused",
      [FOUNDER]: "refused",
      [REMOVED]: "refused",
      [UNKNOWN]: "refused",
    };
    const TABLES: ReadonlyArray<{
      title: string;
      owner: string;
      creator: string | null;
      table: Record<string, Row>;
    }> = [
      {
        title: "organisation project with a creator",
        owner: ORG,
        creator: CREATOR,
        table: withCreator,
      },
      {
        title: "organisation project without a creator",
        owner: ORG,
        creator: null,
        table: noCreator,
      },
      {
        title: "organisation project whose creator left",
        owner: ORG,
        creator: REMOVED,
        table: { ...noCreator, [CREATOR]: [T, F, F, F] },
      },
      {
        title: "personal project",
        owner: PERSONAL,
        creator: PERSONAL,
        table: personal,
      },
    ];

    for (const c of TABLES) {
      it(`${c.title}: read, write, delete, share, take back, create`, async () => {
        const want = (ok: boolean) => (ok ? 200 : 403);
        for (const [who, row] of Object.entries(c.table)) {
          const label = `${who}`;
          const refused = row === "refused";
          const [w, d, s, r] = refused ? [F, F, F, F] : row;
          let id = await fresh(c.owner, c.creator);
          assert.equal(
            (await get(who, c.owner, id)).status,
            want(!refused),
            `${label} read`,
          );
          assert.equal(
            (await put(who, c.owner, id)).status,
            want(w),
            `${label} write`,
          );
          assert.equal(
            (await post(who, c.owner, id, "@outsider")).status,
            want(s),
            `${label} share`,
          );
          assert.equal(
            (await revoke(who, c.owner, id, READER)).status,
            want(r),
            `${label} take back`,
          );
          id = await fresh(c.owner, c.creator);
          assert.equal(
            (await del(who, c.owner, id)).status,
            want(d),
            `${label} delete`,
          );
          assert.equal(await exists(c.owner, id), !d, `${label} delete effect`);
          // Create: a new id under this owner. Only the owner tenant's own
          // people may; a share does not mint projects.
          const created = await put(who, c.owner, randomUUID());
          const mayCreate =
            who === PERSONAL ||
            (c.owner === ORG &&
              [CREATOR, OTHER, WS_ADMIN, FOUNDER].includes(who));
          assert.equal(
            created.status,
            mayCreate ? 201 : 403,
            `${label} create`,
          );
        }
      });
    }
  },
);
