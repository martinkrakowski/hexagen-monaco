// @vitest-environment node
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { SavedProject } from "@hexagen/shared";
import { openPlatformDb } from "../platform-db";
import { PG_MIGRATIONS } from "../pg-migrations/index";
import { runPgMigrations } from "../pg-migrate";
import { LastOwnerError } from "../orgs-store";
import { NotAnOrgMemberError } from "../teams-store";
import { createOwnerDocumentsStore } from "../owner-documents-store";
import { BACKENDS, openBackend } from "../../../test-support/platform-backends";
import { createTestPgDb } from "../../../test-support/pg-test-db";

function project(id: string, name = id, extra: object = {}): SavedProject {
  return {
    id,
    name,
    createdAt: 1,
    updatedAt: 1,
    formState: {},
    ...extra,
  } as unknown as SavedProject;
}

function must<T>(
  r: { success: true; value: T } | { success: false; error: unknown },
): T {
  if (!r.success)
    throw new Error(`expected success, got ${JSON.stringify(r.error)}`);
  return r.value;
}

describe.each(BACKENDS)("project creator and roles (%s)", (kind) => {
  async function creatorOf(
    backend: Awaited<ReturnType<typeof openBackend>>,
    owner: string,
    id: string,
  ): Promise<string | null | undefined> {
    const row = await backend.db.get<{ created_by: string | null }>(
      "SELECT created_by FROM saved_projects WHERE owner_id = ? AND id = ?",
      [owner, id],
    );
    return row?.created_by;
  }

  it("a new project stores its creator", async () => {
    const backend = await openBackend(kind);
    try {
      const store = backend.store.projectsFor("org-1");
      must(await store.createProjectRecord(project("p1"), "user-1"));
      assert.equal(await creatorOf(backend, "org-1", "p1"), "user-1");
    } finally {
      await backend.close();
    }
  });

  it("an update by another member keeps it", async () => {
    const backend = await openBackend(kind);
    try {
      const store = backend.store.projectsFor("org-1");
      must(await store.createProjectRecord(project("p1"), "user-1"));
      must(
        await store.putProject(project("p1", "renamed"), undefined, "user-2"),
      );
      assert.equal(await creatorOf(backend, "org-1", "p1"), "user-1");
      // The bulk replace has the same rule: an existing row keeps its creator.
      must(await store.saveProjects([project("p1", "again")], "user-3"));
      assert.equal(await creatorOf(backend, "org-1", "p1"), "user-1");
      // A row the bulk replace inserts takes the actor passed in.
      must(await store.saveProjects([project("p1"), project("p2")], "user-3"));
      assert.equal(await creatorOf(backend, "org-1", "p2"), "user-3");
    } finally {
      await backend.close();
    }
  });

  it("a creator sent in the body is ignored", async () => {
    const backend = await openBackend(kind);
    try {
      const store = backend.store.projectsFor("org-1");
      const body = { created_by: "mallory", createdBy: "mallory" };
      must(
        await store.createProjectRecord(project("p1", "p1", body), "user-1"),
      );
      assert.equal(await creatorOf(backend, "org-1", "p1"), "user-1");
      must(
        await store.putProject(project("p1", "p1", body), undefined, "user-2"),
      );
      assert.equal(await creatorOf(backend, "org-1", "p1"), "user-1");
      // With no actor the column stays empty rather than taking the body's.
      must(
        await backend.store
          .projectsFor("org-1")
          .createProjectRecord(project("p2", "p2", body)),
      );
      assert.equal(await creatorOf(backend, "org-1", "p2"), null);
    } finally {
      await backend.close();
    }
  });

  it("an unknown role in the database gives no access", async () => {
    const backend = await openBackend(kind);
    try {
      const orgs = backend.store.orgs;
      const org = await orgs.createOrg({
        slug: "acme",
        name: "Acme",
        createdBy: "u-owner",
      });
      await orgs.addMember(org.id, "u-owner", "owner");
      await orgs.addMember(org.id, "u-admin", "workspace_admin");
      await backend.db.run(
        "INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
        [org.id, "u-odd", "superuser", new Date().toISOString()],
      );
      assert.equal(await orgs.memberRole(org.id, "u-admin"), "workspace_admin");
      assert.equal(await orgs.memberRole(org.id, "u-odd"), null);
      assert.deepEqual(await orgs.listOrgIdsForUser("u-odd"), []);
      assert.deepEqual(await orgs.listOrgsForUser("u-odd"), []);
      assert.deepEqual(await orgs.listOrgIdsForUser("u-admin"), [org.id]);
    } finally {
      await backend.close();
    }
  });

  it("an unknown role gives no team membership and no document write", async () => {
    const backend = await openBackend(kind);
    try {
      const orgs = backend.store.orgs;
      const org = await orgs.createOrg({
        slug: "acme",
        name: "Acme",
        createdBy: "u-owner",
      });
      await orgs.addMember(org.id, "u-owner", "owner");
      const team = await backend.store.teams.createTeam({
        orgId: org.id,
        slug: "t",
        name: "T",
        createdBy: "u-owner",
      });
      for (const user of ["u-odd", "u-admin"]) {
        await backend.db.run(
          "INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
          [
            org.id,
            user,
            user === "u-odd" ? "superuser" : "workspace_admin",
            new Date().toISOString(),
          ],
        );
      }
      await assert.rejects(
        backend.store.teams.addMember(team.id, "u-odd", {
          actorId: "u-owner",
        }),
        NotAnOrgMemberError,
      );
      await backend.store.teams.addMember(team.id, "u-admin", {
        actorId: "u-owner",
      });

      const put = (user: string) =>
        createOwnerDocumentsStore(backend.db, org.id, user).put({
          kind: "workspace",
          id: `doc-${user}`,
          payload: {},
        });
      const odd = await put("u-odd");
      assert.equal(odd.success, false);
      if (!odd.success) assert.equal(odd.error.kind, "NotAMember");
      assert.equal((await put("u-admin")).success, true);
    } finally {
      await backend.close();
    }
  });

  it("an unknown org role with a team row gets no shared-project access", async () => {
    const backend = await openBackend(kind);
    try {
      const { orgs, teams, shares } = backend.store;
      const org = await orgs.createOrg({
        slug: "acme",
        name: "Acme",
        createdBy: "u-owner",
      });
      await orgs.addMember(org.id, "u-owner", "owner");
      await orgs.addMember(org.id, "u-mate", "member");
      const team = await teams.createTeam({
        orgId: org.id,
        slug: "t",
        name: "T",
        createdBy: "u-owner",
      });
      await teams.addMember(team.id, "u-mate", { actorId: "u-owner" });
      must(
        await backend.store
          .projectsFor("other-user")
          .createProjectRecord(project("shared-1"), "other-user"),
      );
      await shares.grant({
        ownerId: "other-user",
        projectId: "shared-1",
        granteeType: "team",
        granteeId: team.id,
        role: "read",
        grantedBy: "other-user",
      });
      const access = async () =>
        shares.selectSharedWith({
          userId: "u-mate",
          orgIds: await orgs.listOrgIdsForUser("u-mate"),
          teamIds: await teams.listTeamIdsForUser("u-mate"),
        });
      // Non-vacuity: with a known role the team grant reaches the user.
      assert.equal((await access()).length, 1);
      await backend.db.run(
        "UPDATE org_members SET role = ? WHERE org_id = ? AND user_id = ?",
        ["superuser", org.id, "u-mate"],
      );
      assert.deepEqual(await teams.listTeamIdsForUser("u-mate"), []);
      assert.deepEqual(await access(), []);
    } finally {
      await backend.close();
    }
  });

  it("an invitation accepts the workspace admin role and refuses an unknown one", async () => {
    const backend = await openBackend(kind);
    try {
      const orgs = backend.store.orgs;
      const org = await orgs.createOrg({
        slug: "acme",
        name: "Acme",
        createdBy: "u-owner",
      });
      await orgs.addMember(org.id, "u-owner", "owner");
      const invite = await orgs.invite(org.id, "newcomer", "workspace_admin", {
        actorId: "u-owner",
      });
      assert.equal(invite.role, "workspace_admin");
      const stored = await backend.db.get<{ role: string }>(
        "SELECT role FROM org_invites WHERE org_id = ? AND github_login = ?",
        [org.id, "newcomer"],
      );
      assert.equal(stored?.role, "workspace_admin");
      const joined = await orgs.acceptInvitesForLogin("u-new", "newcomer");
      assert.deepEqual(joined, [org.id]);
      assert.equal(await orgs.memberRole(org.id, "u-new"), "workspace_admin");
      await assert.rejects(
        orgs.invite(org.id, "other", "superuser" as never, {
          actorId: "u-owner",
        }),
        /invalid org role/,
      );
    } finally {
      await backend.close();
    }
  });

  it("the last owner still cannot be removed or changed to workspace admin", async () => {
    const backend = await openBackend(kind);
    try {
      const orgs = backend.store.orgs;
      const org = await orgs.createOrg({
        slug: "acme",
        name: "Acme",
        createdBy: "u-owner",
      });
      await orgs.addMember(org.id, "u-owner", "owner");
      await orgs.addMember(org.id, "u-admin", "workspace_admin");
      await assert.rejects(
        orgs.changeMemberRole(org.id, "u-owner", "workspace_admin"),
        LastOwnerError,
      );
      await assert.rejects(
        orgs.removeMember(org.id, "u-owner"),
        LastOwnerError,
      );
      assert.equal(await orgs.memberRole(org.id, "u-owner"), "owner");
      // A second owner makes the same change legal.
      await orgs.addMember(org.id, "u-owner-2", "owner");
      assert.equal(
        await orgs.changeMemberRole(org.id, "u-owner", "workspace_admin"),
        true,
      );
    } finally {
      await backend.close();
    }
  });
});

describe("project creator migration", () => {
  it("sqlite: a legacy row with an empty owner id gets no creator", () => {
    const path = join(mkdtempSync(join(tmpdir(), "hx-creator-")), "p.db");
    const raw = new Database(path);
    raw.exec(`
      CREATE TABLE saved_projects (
        id TEXT NOT NULL, name TEXT NOT NULL, payload TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        ord INTEGER NOT NULL);
      INSERT INTO saved_projects VALUES ('a','a','{}',1,1,0);
    `);
    raw.close();
    const db = openPlatformDb(path);
    const rows = db
      .prepare("SELECT owner_id, created_by FROM saved_projects")
      .all();
    db.close();
    assert.deepEqual(rows, [{ owner_id: "", created_by: null }]);
  });

  it("sqlite: old personal projects get their owner, old organisation projects stay empty, and a second open changes nothing", () => {
    const path = join(mkdtempSync(join(tmpdir(), "hx-creator-")), "p.db");
    const raw = new Database(path);
    raw.exec(`
      CREATE TABLE saved_projects (
        id TEXT NOT NULL, owner_id TEXT NOT NULL, name TEXT NOT NULL,
        payload TEXT NOT NULL, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, ord INTEGER NOT NULL,
        rev INTEGER NOT NULL DEFAULT 1, updated_by TEXT,
        PRIMARY KEY (owner_id, id));
      CREATE TABLE orgs (id TEXT PRIMARY KEY, slug TEXT NOT NULL,
        name TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO orgs VALUES ('org-1','acme','Acme','u1','2020-01-01');
      INSERT INTO saved_projects (id, owner_id, name, payload, created_at, updated_at, ord, updated_by)
        VALUES ('a','user-1','a','{}',1,1,0,'someone'),
               ('b','org-1','b','{}',1,1,0,'someone');
    `);
    raw.close();

    const snapshot = (db: Database.Database) =>
      db
        .prepare(
          "SELECT id, owner_id, created_by, updated_by FROM saved_projects ORDER BY id",
        )
        .all();
    const first = openPlatformDb(path);
    const afterFirst = snapshot(first);
    first.close();
    assert.deepEqual(afterFirst, [
      {
        id: "a",
        owner_id: "user-1",
        created_by: "user-1",
        updated_by: "someone",
      },
      { id: "b", owner_id: "org-1", created_by: null, updated_by: "someone" },
    ]);
    const second = openPlatformDb(path);
    assert.deepEqual(snapshot(second), afterFirst);
    second.close();
  });

  it("postgres: old personal projects get their owner, old organisation projects stay empty, and running the migration twice changes nothing", async () => {
    const { pool, drop } = await createTestPgDb({ empty: true });
    try {
      const creator = PG_MIGRATIONS.find((m) => m.name === "project_creator");
      assert.ok(creator, "the project_creator migration is registered");
      const before = PG_MIGRATIONS.filter((m) => m.version < creator.version);
      await runPgMigrations(pool, before);
      await pool.query(
        "INSERT INTO orgs (id, slug, name, created_by, created_at) VALUES ('org-1','acme','Acme','u1', now())",
      );
      await pool.query(
        `INSERT INTO saved_projects (id, owner_id, name, payload, created_at, updated_at, ord, updated_by)
         VALUES ('a','user-1','a','{}',now(),now(),0,'someone'),
                ('b','org-1','b','{}',now(),now(),0,'someone'),
                ('c','','c','{}',now(),now(),0,'someone')`,
      );
      await runPgMigrations(pool);
      const read = () =>
        pool.query(
          "SELECT id, owner_id, created_by, updated_by FROM saved_projects ORDER BY id",
        );
      const first = (await read()).rows;
      assert.deepEqual(first, [
        {
          id: "a",
          owner_id: "user-1",
          created_by: "user-1",
          updated_by: "someone",
        },
        { id: "b", owner_id: "org-1", created_by: null, updated_by: "someone" },
        { id: "c", owner_id: "", created_by: null, updated_by: "someone" },
      ]);
      // The SQL itself, run a second time, changes nothing.
      await pool.query(creator.sql);
      assert.deepEqual((await read()).rows, first);
      assert.deepEqual((await runPgMigrations(pool)).applied, []);
    } finally {
      await drop();
    }
  });
});
