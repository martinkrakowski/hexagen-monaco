// @vitest-environment node
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { AlreadyMemberError, createOrgsRepository } from "../orgs-store";
import type { PlatformDb, PlatformDbSession } from "../db";
import type { AuditAction } from "../audit-log-store";
import {
  BACKENDS,
  openBackend,
  type Backend,
} from "../../../test-support/platform-backends";

const OWNER = { actorId: "founder" };

async function seed(backend: Backend) {
  const org = await backend.store.orgs.createOrg({
    slug: "acme",
    name: "Acme",
    createdBy: "founder",
  });
  await backend.store.orgs.addMember(org.id, "founder", "owner");
  return org;
}

/** A user who holds `login` now; the id is minted by the adapter contract. */
let minted = 0;
async function userWithLogin(backend: Backend, login: string) {
  const user = await backend.store.auth.createUser({
    name: login,
    email: `${login}-${minted++}@example.test`,
    emailVerified: null,
  } as never);
  await backend.store.auth.setGithubLogin(user.id, login);
  return user.id;
}

const signIn = (backend: Backend, userId: string, login: string) =>
  backend.store.orgs.acceptInvitesForLogin(userId, login);

const auditCount = (backend: Backend, action: AuditAction, orgId: string) =>
  backend.store.audit.countFor(action, orgId);

describe.each(BACKENDS)("org invitation lifecycle (%s", (kind) => {
  it("join, remove, invite again, sign in: member again, with the new role", async () => {
    const backend = await openBackend(kind);
    try {
      const orgs = backend.store.orgs;
      const org = await seed(backend);
      const ada = await userWithLogin(backend, "ada");

      await orgs.invite(org.id, "ada", "member", OWNER);
      assert.deepEqual(await signIn(backend, ada, "ada"), [org.id]);
      assert.equal(await orgs.memberRole(org.id, ada), "member");

      await orgs.removeMember(org.id, ada, OWNER);
      assert.equal(await orgs.memberRole(org.id, ada), null);

      const again = await orgs.invite(org.id, "ada", "owner", {
        actorId: "founder",
      });
      assert.equal(again.acceptedAt, null);
      assert.equal(again.role, "owner");
      assert.deepEqual(
        (await orgs.listPendingInvites(org.id)).map((i) => i.githubLogin),
        ["ada"],
      );
      assert.equal(await auditCount(backend, "org.invite", org.id), 2);

      assert.deepEqual(await signIn(backend, ada, "ada"), [org.id]);
      assert.equal(await orgs.memberRole(org.id, ada), "owner");
    } finally {
      await backend.close();
    }
  });

  it("leave by yourself, then invited again", async () => {
    const backend = await openBackend(kind);
    try {
      const orgs = backend.store.orgs;
      const org = await seed(backend);
      const ada = await userWithLogin(backend, "ada");
      await orgs.invite(org.id, "ada", "member", OWNER);
      await signIn(backend, ada, "ada");

      await orgs.removeMember(org.id, ada, { actorId: ada });
      await orgs.invite(org.id, "Ada", "member", OWNER);
      assert.deepEqual(await signIn(backend, ada, "ada"), [org.id]);
      assert.equal(await orgs.memberRole(org.id, ada), "member");
    } finally {
      await backend.close();
    }
  });

  it("inviting a present member changes nothing", async () => {
    const backend = await openBackend(kind);
    try {
      const orgs = backend.store.orgs;
      const org = await seed(backend);
      const ada = await userWithLogin(backend, "ada");
      await orgs.invite(org.id, "ada", "owner", OWNER);
      await signIn(backend, ada, "ada");

      const rowBefore = await backend.db.get(
        "SELECT * FROM org_invites WHERE org_id = ? AND github_login = ?",
        [org.id, "ada"],
      );
      const invitesBefore = await auditCount(backend, "org.invite", org.id);

      await assert.rejects(
        orgs.invite(org.id, "ADA", "member", OWNER),
        AlreadyMemberError,
      );

      assert.deepEqual(
        await backend.db.get(
          "SELECT * FROM org_invites WHERE org_id = ? AND github_login = ?",
          [org.id, "ada"],
        ),
        rowBefore,
        "the stored row is untouched",
      );
      assert.equal(await orgs.memberRole(org.id, ada), "owner");
      assert.deepEqual(await orgs.listPendingInvites(org.id), []);
      assert.equal(
        await auditCount(backend, "org.invite", org.id),
        invitesBefore,
      );
    } finally {
      await backend.close();
    }
  });

  it("a member who never had an invitation row is also refused", async () => {
    const backend = await openBackend(kind);
    try {
      const orgs = backend.store.orgs;
      const org = await seed(backend);
      const ada = await userWithLogin(backend, "ada");
      await orgs.addMember(org.id, ada, "owner");

      await assert.rejects(
        orgs.invite(org.id, "ada", "member", OWNER),
        AlreadyMemberError,
      );
      assert.equal(await orgs.memberRole(org.id, ada), "owner");
      assert.deepEqual(await orgs.listPendingInvites(org.id), []);
      assert.equal(await auditCount(backend, "org.invite", org.id), 0);
    } finally {
      await backend.close();
    }
  });

  it("a login that changed hands joins only whoever holds it at sign-in", async () => {
    const backend = await openBackend(kind);
    try {
      const orgs = backend.store.orgs;
      const org = await seed(backend);
      const first = await userWithLogin(backend, "ada");
      await orgs.invite(org.id, "ada", "member", OWNER);
      await signIn(backend, first, "ada");
      await orgs.removeMember(org.id, first, OWNER);

      // The first holder renames; somebody else now holds the login.
      await backend.store.auth.setGithubLogin(first, "ada-renamed");
      const second = await userWithLogin(backend, "ada");

      await orgs.invite(org.id, "ada", "member", OWNER);
      assert.equal(await orgs.memberRole(org.id, second), null);
      assert.deepEqual(await signIn(backend, second, "ada"), [org.id]);
      assert.equal(await orgs.memberRole(org.id, second), "member");
      assert.equal(await orgs.memberRole(org.id, first), null);
    } finally {
      await backend.close();
    }
  });

  it("a cancelled invitation gives no membership at sign-in", async () => {
    const backend = await openBackend(kind);
    try {
      const orgs = backend.store.orgs;
      const org = await seed(backend);
      const ada = await userWithLogin(backend, "ada");
      await orgs.invite(org.id, "ada", "member", OWNER);

      await orgs.cancelInvite(org.id, "Ada", OWNER);
      assert.deepEqual(await orgs.listPendingInvites(org.id), []);
      assert.deepEqual(await signIn(backend, ada, "ada"), []);
      assert.equal(await orgs.memberRole(org.id, ada), null);
      assert.equal(await auditCount(backend, "org.invite.cancel", org.id), 1);
    } finally {
      await backend.close();
    }
  });

  it("cancelling an unknown or already cancelled invitation is silent and writes nothing", async () => {
    const backend = await openBackend(kind);
    try {
      const orgs = backend.store.orgs;
      const org = await seed(backend);
      await orgs.cancelInvite(org.id, "nobody", OWNER);
      await orgs.invite(org.id, "ada", "member", OWNER);
      await orgs.cancelInvite(org.id, "ada", OWNER);
      await orgs.cancelInvite(org.id, "ada", OWNER);
      assert.equal(await auditCount(backend, "org.invite.cancel", org.id), 1);
    } finally {
      await backend.close();
    }
  });

  it("cancelling never touches an accepted invitation or the membership", async () => {
    const backend = await openBackend(kind);
    try {
      const orgs = backend.store.orgs;
      const org = await seed(backend);
      const ada = await userWithLogin(backend, "ada");
      await orgs.invite(org.id, "ada", "member", OWNER);
      await signIn(backend, ada, "ada");

      await orgs.cancelInvite(org.id, "ada", OWNER);
      assert.equal(await orgs.memberRole(org.id, ada), "member");
      assert.ok(
        await backend.db.get(
          "SELECT 1 AS ok FROM org_invites WHERE org_id = ? AND github_login = ?",
          [org.id, "ada"],
        ),
        "the accepted row stays as history",
      );
      assert.equal(await auditCount(backend, "org.invite.cancel", org.id), 0);
    } finally {
      await backend.close();
    }
  });

  it("cancelling in one org leaves another org's invitation alone", async () => {
    const backend = await openBackend(kind);
    try {
      const orgs = backend.store.orgs;
      const org = await seed(backend);
      const other = await orgs.createOrg({
        slug: "beta",
        name: "Beta",
        createdBy: "founder",
      });
      await orgs.invite(org.id, "ada", "member", OWNER);
      await orgs.invite(other.id, "ada", "member", OWNER);
      await orgs.cancelInvite(org.id, "ada", OWNER);
      assert.deepEqual(
        (await orgs.listPendingInvites(other.id)).map((i) => i.githubLogin),
        ["ada"],
      );
    } finally {
      await backend.close();
    }
  });

  it("cancel and sign-in at the same time end in one clear state", async () => {
    // SQLite serialises the two calls, one after the other; Postgres runs them
    // on separate connections. Either order must end in exactly one state.
    for (let round = 0; round < 5; round += 1) {
      const backend = await openBackend(kind, { pgMax: 4 });
      try {
        const orgs = backend.store.orgs;
        const org = await seed(backend);
        const ada = await userWithLogin(backend, "ada");
        await orgs.invite(org.id, "ada", "member", OWNER);

        const [, joined] = await Promise.all([
          orgs.cancelInvite(org.id, "ada", OWNER),
          signIn(backend, ada, "ada"),
        ]);

        const role = await orgs.memberRole(org.id, ada);
        const cancels = await auditCount(backend, "org.invite.cancel", org.id);
        const accepts = await auditCount(backend, "org.invite.accept", org.id);
        const row = await backend.db.get<{ accepted_at: string | null }>(
          "SELECT accepted_at FROM org_invites WHERE org_id = ? AND github_login = ?",
          [org.id, "ada"],
        );
        const pending = await orgs.listPendingInvites(org.id);
        if (role === "member") {
          // Sign-in won: member, the row stays as accepted history, no pending.
          assert.deepEqual(joined, [org.id]);
          assert.ok(row?.accepted_at, "the row is stamped accepted");
          assert.deepEqual(pending, []);
          assert.equal(cancels, 0, "a cancel that lost is not recorded");
          assert.equal(accepts, 1);
        } else {
          // Cancel won: no membership, no row at all, no pending.
          assert.equal(role, null);
          assert.deepEqual(joined, []);
          assert.equal(row, undefined, "the invitation row is gone");
          assert.deepEqual(pending, []);
          assert.equal(cancels, 1);
          assert.equal(accepts, 0);
        }
      } finally {
        await backend.close();
      }
    }
  });

  it("a member who joins between the check and the write is refused and the row is not reset", async () => {
    const backend = await openBackend(kind);
    try {
      const org = await seed(backend);
      const ada = await userWithLogin(backend, "ada");
      await backend.store.orgs.invite(org.id, "ada", "member", OWNER);
      await signIn(backend, ada, "ada");
      await backend.store.orgs.removeMember(org.id, ada, OWNER);

      // Inside the invite's own transaction, ada joins right before the
      // upsert runs: the earlier membership read saw nobody.
      const joinBeforeUpsert = (
        session: PlatformDbSession,
      ): PlatformDbSession => ({
        get: (sql, params) => session.get(sql, params),
        all: (sql, params) => session.all(sql, params),
        run: async (sql, params) => {
          if (sql.includes("INSERT INTO org_invites")) {
            await session.run(
              "INSERT INTO org_members (org_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
              [org.id, ada, "member", new Date().toISOString()],
            );
          }
          return session.run(sql, params);
        },
      });
      const racing: PlatformDb = {
        ...backend.db,
        get: backend.db.get,
        all: backend.db.all,
        run: backend.db.run,
        transaction: (fn) =>
          backend.db.transaction((tx) => fn(joinBeforeUpsert(tx))),
      };
      const orgs = createOrgsRepository(racing);

      const invitesBefore = await auditCount(backend, "org.invite", org.id);
      await assert.rejects(
        orgs.invite(org.id, "ada", "owner", OWNER),
        AlreadyMemberError,
      );
      // The refusal rolled the transaction back: the join is not kept either,
      // and the accepted row was not reset.
      assert.equal(await orgs.memberRole(org.id, ada), null);
      const row = await backend.db.get<{ accepted_at: string | null }>(
        "SELECT accepted_at FROM org_invites WHERE org_id = ? AND github_login = ?",
        [org.id, "ada"],
      );
      assert.ok(row?.accepted_at, "the accepted row was not reset");
      assert.equal(
        await auditCount(backend, "org.invite", org.id),
        invitesBefore,
      );
    } finally {
      await backend.close();
    }
  });
});
