import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";

vi.mock("next-auth/jwt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-auth/jwt")>()),
  getToken: vi.fn(),
}));

import { getToken } from "next-auth/jwt";
import { DELETE as cancelInvite } from "../[orgId]/invites/[login]/route";
import { getPlatformStore, closePlatformStore } from "../../../../lib/platform";
import {
  BACKENDS,
  type BackendKind,
} from "../../../../test-support/platform-backends";
import { createTestPgDb } from "../../../../test-support/pg-test-db";

const ORG = "org-acme";

function signedInAs(sub: string | null): void {
  vi.mocked(getToken).mockResolvedValue(sub ? ({ sub } as never) : null);
}

const del = (login: string) =>
  new NextRequest(`http://localhost/api/orgs/${ORG}/invites/${login}`, {
    method: "DELETE",
  });
const params = (login: string) => ({
  params: Promise.resolve({ orgId: ORG, login }),
});

async function seed() {
  const store = getPlatformStore();
  await store.orgs.createOrg({
    id: ORG,
    slug: "acme",
    name: "Acme",
    createdBy: "founder",
  });
  await store.orgs.addMember(ORG, "founder", "owner");
  await store.orgs.addMember(ORG, "dev-1", "member");
  await store.orgs.invite(ORG, "ada", "member", { actorId: "founder" });
  return store;
}

describe.each(BACKENDS)(
  "DELETE /api/orgs/[orgId]/invites/[login] (%s",
  (kind: BackendKind) => {
    let dropPg: (() => Promise<void>) | null = null;
    const savedUrl = process.env.DATABASE_URL;

    beforeEach(async () => {
      await closePlatformStore();
      vi.mocked(getToken).mockReset();
      // The route reads the process-wide store: DATABASE_URL picks Postgres.
      if (kind === "postgres") {
        const pg = await createTestPgDb();
        dropPg = pg.drop;
        process.env.DATABASE_URL = pg.url;
      } else {
        delete process.env.DATABASE_URL;
      }
    });
    afterEach(async () => {
      await closePlatformStore();
      if (dropPg) await dropPg();
      dropPg = null;
      if (savedUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = savedUrl;
    });

    it("401 without a session", async () => {
      await seed();
      signedInAs(null);
      const res = await cancelInvite(del("ada"), params("ada"));
      assert.equal(res.status, 401);
    });

    it("403 for a member who is not an owner, and the invitation stays", async () => {
      const store = await seed();
      signedInAs("dev-1");
      const res = await cancelInvite(del("ada"), params("ada"));
      assert.equal(res.status, 403);
      assert.equal((await store.orgs.listPendingInvites(ORG)).length, 1);
    });

    it("403 for an outsider", async () => {
      const store = await seed();
      signedInAs("outsider");
      const res = await cancelInvite(del("ada"), params("ada"));
      assert.equal(res.status, 403);
      assert.equal((await store.orgs.listPendingInvites(ORG)).length, 1);
    });

    it("400 on a handle GitHub could never issue", async () => {
      await seed();
      signedInAs("founder");
      const res = await cancelInvite(del("-ada"), params("-ada"));
      assert.equal(res.status, 400);
    });

    it("204 for an owner, then the same 204 for unknown and already cancelled", async () => {
      const store = await seed();
      signedInAs("founder");
      const first = await cancelInvite(del("Ada"), params("Ada"));
      assert.equal(first.status, 204);
      assert.deepEqual(await store.orgs.listPendingInvites(ORG), []);
      assert.equal(await store.audit.countFor("org.invite.cancel", ORG), 1);

      const again = await cancelInvite(del("ada"), params("ada"));
      assert.equal(again.status, 204);
      const unknown = await cancelInvite(del("nobody"), params("nobody"));
      assert.equal(unknown.status, 204);
      assert.equal(await store.audit.countFor("org.invite.cancel", ORG), 1);
    });

    it("a cancelled invitation gives no membership at sign-in", async () => {
      const store = await seed();
      signedInAs("founder");
      await cancelInvite(del("ada"), params("ada"));
      assert.deepEqual(
        await store.orgs.acceptInvitesForLogin("ada-id", "ada"),
        [],
      );
      assert.equal(await store.orgs.memberRole(ORG, "ada-id"), null);
    });
  },
);
