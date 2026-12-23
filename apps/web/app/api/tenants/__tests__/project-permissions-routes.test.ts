import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import type { SavedProject } from "@hexagen/shared";

vi.mock("next-auth/jwt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-auth/jwt")>()),
  getToken: vi.fn(),
}));

import { getToken } from "next-auth/jwt";
import { GET as TENANT_LIST } from "../[ownerId]/projects/route";
import { DELETE as TENANT_DELETE } from "../[ownerId]/projects/[projectId]/route";
import {
  GET as SHARES_GET,
  POST as SHARES_POST,
} from "../[ownerId]/projects/[projectId]/shares/route";
import { DELETE as SHARE_DELETE } from "../[ownerId]/projects/[projectId]/shares/[granteeType]/[granteeId]/route";
import { PUT as ALIAS_BULK_PUT } from "../../projects/route";
import { closePlatformStore, getPlatformStore } from "../../../../lib/platform";
import { openPlatformDb } from "../../../../lib/platform/platform-db";

/**
 * Who may delete and share an organisation project, through the real routes
 * and the real store (SQLite here; the same rules run on both databases in
 * the platform store tests).
 */

const ORG = "org-acme";
const FOUNDER = "user-founder";
const WS_ADMIN = "user-wsadmin";
const CREATOR = "user-creator";
const OTHER = "user-other";
const OUTSIDER = "user-outsider";
const READER = "user-reader";
const P1 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const P_NOCREATOR = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

function sample(id: string): SavedProject {
  return {
    id,
    name: `project ${id.slice(0, 4)}`,
    schemaVersion: 4,
    createdAt: 1,
    updatedAt: 1,
    formState: {},
    manifestYaml: "system: x\nbounded_contexts: []\n",
  } as SavedProject;
}

const signedInAs = (sub: string) =>
  vi.mocked(getToken).mockResolvedValue({ sub } as never);

const itemUrl = (id: string) =>
  `http://localhost/api/tenants/${ORG}/projects/${id}`;
const itemParams = (id: string) => ({
  params: Promise.resolve({ ownerId: ORG, projectId: id }),
});
const del = (as: string, id: string) => {
  signedInAs(as);
  return TENANT_DELETE(
    new NextRequest(itemUrl(id), { method: "DELETE" }),
    itemParams(id),
  );
};
const post = (as: string, id: string, grantee: string) => {
  signedInAs(as);
  return SHARES_POST(
    new NextRequest(`${itemUrl(id)}/shares`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grantee, role: "read" }),
    }),
    itemParams(id),
  );
};
const listShares = (as: string, id: string) => {
  signedInAs(as);
  return SHARES_GET(new NextRequest(`${itemUrl(id)}/shares`), itemParams(id));
};
const revoke = (as: string, id: string, userId: string) => {
  signedInAs(as);
  return SHARE_DELETE(
    new NextRequest(`${itemUrl(id)}/shares/user/${userId}`, {
      method: "DELETE",
    }),
    {
      params: Promise.resolve({
        ownerId: ORG,
        projectId: id,
        granteeType: "user",
        granteeId: userId,
      }),
    },
  );
};

let dbPath = "";

function rows(sql: string, ...args: string[]): unknown[] {
  const db = openPlatformDb(dbPath);
  try {
    return db.prepare(sql).all(...args);
  } finally {
    db.close();
  }
}
const auditDeletes = () =>
  rows(
    "SELECT subject_id, actor_id FROM audit_log WHERE action = 'project.delete'",
  );
const liveShares = (id: string) =>
  rows(
    "SELECT 1 FROM project_shares WHERE project_id = ? AND revoked_at IS NULL",
    id,
  ).length;
const exists = async (id: string) =>
  Boolean(
    (await getPlatformStore().projectsFor(ORG).getProject(id)).success &&
    (await getPlatformStore().projectsFor(ORG).getCreator(id)) !== undefined &&
    rows("SELECT 1 FROM saved_projects WHERE owner_id = ? AND id = ?", ORG, id)
      .length,
  );

async function seed() {
  const store = getPlatformStore();
  await store.orgs.createOrgWithOwner(
    { id: ORG, slug: "acme", name: "Acme", createdBy: FOUNDER },
    { actorId: FOUNDER },
  );
  await store.orgs.addMember(ORG, WS_ADMIN, "workspace_admin");
  await store.orgs.addMember(ORG, CREATOR, "member");
  await store.orgs.addMember(ORG, OTHER, "member");
  await store.projectsFor(ORG).createProjectRecord(sample(P1), CREATOR);
  await store.projectsFor(ORG).createProjectRecord(sample(P_NOCREATOR));
  const db = openPlatformDb(dbPath);
  try {
    for (const [id, login] of [
      [READER, "reader"],
      [OUTSIDER, "outsider"],
    ]) {
      db.prepare(
        "INSERT OR IGNORE INTO users (id, name, email, created_at) VALUES (?, ?, ?, ?)",
      ).run(id, login, `${login}@example.test`, new Date().toISOString());
    }
  } finally {
    db.close();
  }
  await store.auth.setGithubLogin(READER, "reader");
  await store.auth.setGithubLogin(OUTSIDER, "outsider");
}

describe("who may delete and share an organisation project", () => {
  beforeEach(async () => {
    await closePlatformStore();
    dbPath = join(mkdtempSync(join(tmpdir(), "hx-perm-route-")), "p.db");
    vi.stubEnv("PLATFORM_DB_PATH", dbPath);
    vi.mocked(getToken).mockReset();
    await seed();
  });
  afterEach(async () => {
    await closePlatformStore();
    vi.unstubAllEnvs();
  });

  it("another member is refused with a clear text and the project stays", async () => {
    const res = await del(OTHER, P1);
    assert.equal(res.status, 403);
    const body = (await res.json()) as { message: string };
    assert.match(body.message, /creator|admin/i);
    assert.equal(await exists(P1), true);
    assert.equal(auditDeletes().length, 0);
  });

  it("an outsider gets the uniform answer, not the clear text", async () => {
    const res = await del(OUTSIDER, P1);
    assert.equal(res.status, 403);
    const body = (await res.json()) as { message: string };
    assert.equal(body.message, "You do not have access to this project");
    assert.equal(await exists(P1), true);
  });

  it("a person with a write share may edit but not delete", async () => {
    const store = getPlatformStore();
    await store.shares.grant({
      ownerId: ORG,
      projectId: P1,
      granteeType: "user",
      granteeId: READER,
      role: "write",
      grantedBy: CREATOR,
    });
    const res = await del(READER, P1);
    assert.equal(res.status, 403);
    assert.equal(await exists(P1), true);
  });

  it("the creator, a workspace admin and an organisation admin may delete", async () => {
    for (const [who, id] of [
      [CREATOR, P1],
      [WS_ADMIN, P_NOCREATOR],
    ] as const) {
      assert.equal((await del(who, id)).status, 200, who);
      assert.equal(await exists(id), false, who);
    }
    const store = getPlatformStore();
    await store.projectsFor(ORG).createProjectRecord(sample(P1));
    assert.equal((await del(FOUNDER, P1)).status, 200);
    assert.equal(auditDeletes().length, 3);
  });

  it("a project with no recorded creator is deleted only by an admin", async () => {
    assert.equal((await del(CREATOR, P_NOCREATOR)).status, 403);
    assert.equal((await del(OTHER, P_NOCREATOR)).status, 403);
    assert.equal(await exists(P_NOCREATOR), true);
    assert.equal((await del(WS_ADMIN, P_NOCREATOR)).status, 200);
  });

  it("a delete writes one audit row, a refused delete none", async () => {
    await del(OTHER, P1);
    assert.equal(auditDeletes().length, 0);
    await del(CREATOR, P1);
    assert.deepEqual(auditDeletes(), [{ subject_id: P1, actor_id: CREATOR }]);
    const detail = rows(
      "SELECT subject_owner_id, detail FROM audit_log WHERE action = 'project.delete'",
    ) as { subject_owner_id: string; detail: string }[];
    assert.equal(detail[0]?.subject_owner_id, ORG);
    assert.match(detail[0]?.detail ?? "", /project dddd/);
  });

  it("deleting a project ends its shares", async () => {
    assert.equal((await post(CREATOR, P1, "@reader")).status, 200);
    assert.equal(liveShares(P1), 1);
    assert.equal((await del(CREATOR, P1)).status, 200);
    assert.equal(liveShares(P1), 0);
  });

  it("a member cannot delete by leaving a project out of a bulk save", async () => {
    signedInAs(OTHER);
    const res = await ALIAS_BULK_PUT(
      new NextRequest("http://localhost/api/projects", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projects: [] }),
      }),
    );
    assert.equal(res.status, 200);
    // The save reached only the caller's own space.
    assert.equal(await exists(P1), true);
    assert.equal(await exists(P_NOCREATOR), true);
  });

  it("only the creator makes a new share", async () => {
    assert.equal((await post(OTHER, P1, "@reader")).status, 403);
    assert.equal((await post(WS_ADMIN, P1, "@reader")).status, 403);
    assert.equal((await post(FOUNDER, P1, "@reader")).status, 403);
    assert.equal(liveShares(P1), 0);
    assert.equal((await post(CREATOR, P1, "@reader")).status, 200);
    assert.equal(liveShares(P1), 1);
  });

  it("admins and the creator take a share back; another member may not", async () => {
    await post(CREATOR, P1, "@reader");
    assert.equal((await revoke(OTHER, P1, READER)).status, 403);
    assert.equal(liveShares(P1), 1);
    assert.equal((await revoke(WS_ADMIN, P1, READER)).status, 200);
    assert.equal(liveShares(P1), 0);
    await post(CREATOR, P1, "@reader");
    assert.equal((await revoke(FOUNDER, P1, READER)).status, 200);
    await post(CREATOR, P1, "@reader");
    assert.equal((await revoke(CREATOR, P1, READER)).status, 200);
  });

  it("the share list is for those who may share or take back", async () => {
    await post(CREATOR, P1, "@reader");
    assert.equal((await listShares(CREATOR, P1)).status, 200);
    assert.equal((await listShares(WS_ADMIN, P1)).status, 200);
    assert.equal((await listShares(FOUNDER, P1)).status, 200);
    assert.equal((await listShares(OTHER, P1)).status, 403);
  });

  it("the list answer carries what the caller may do with each project", async () => {
    const asCan = async (who: string) => {
      signedInAs(who);
      const res = await TENANT_LIST(
        new NextRequest(`http://localhost/api/tenants/${ORG}/projects`),
        { params: Promise.resolve({ ownerId: ORG }) },
      );
      assert.equal(res.status, 200);
      return (
        (await res.json()) as { can: Record<string, Record<string, boolean>> }
      ).can;
    };
    const creator = await asCan(CREATOR);
    assert.deepEqual(creator[P1], {
      write: true,
      create: true,
      delete: true,
      share: true,
      revokeShare: true,
    });
    assert.equal(creator[P_NOCREATOR]?.delete, false);
    const member = await asCan(OTHER);
    assert.equal(member[P1]?.delete, false);
    assert.equal(member[P1]?.write, true);
    const admin = await asCan(WS_ADMIN);
    assert.equal(admin[P1]?.delete, true);
    assert.equal(admin[P1]?.share, false);
    assert.equal(admin[P1]?.revokeShare, true);
  });
});
