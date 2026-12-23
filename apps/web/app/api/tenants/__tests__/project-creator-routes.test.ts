import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { NextRequest } from "next/server";
import type { SavedProject } from "@hexagen/shared";

vi.mock("next-auth/jwt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-auth/jwt")>()),
  getToken: vi.fn(),
}));

import { getToken } from "next-auth/jwt";
import { POST as TENANT_CREATE } from "../[ownerId]/projects/route";
import { PUT as TENANT_PUT } from "../[ownerId]/projects/[projectId]/route";
import { PUT as ALIAS_BULK_PUT } from "../../projects/route";
import { closePlatformStore, getPlatformStore } from "../../../../lib/platform";

/**
 * Route level: the creator comes from the session user. These run on the
 * route's own store (SQLite); the route test support has no Postgres store,
 * so the Postgres side is covered at the store level.
 */

const ORG = "org-acme";
const MEMBER = "user-member";
const OTHER = "user-other";
const P1 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const P2 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

function sample(id: string, name = "p", extra: object = {}): SavedProject {
  return {
    id,
    name,
    schemaVersion: 4,
    createdAt: 1,
    updatedAt: 1,
    formState: {},
    manifestYaml: `system: ${name}\nbounded_contexts: []\n`,
    ...extra,
  } as SavedProject;
}

const BODY_CREATOR = { created_by: "mallory", createdBy: "mallory" };

function signedInAs(sub: string): void {
  vi.mocked(getToken).mockResolvedValue({ sub } as never);
}

function send(method: string, url: string, body: unknown): NextRequest {
  return new NextRequest(url, {
    method,
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

async function seed() {
  const store = getPlatformStore();
  await store.orgs.createOrgWithOwner(
    { id: ORG, slug: "acme", name: "Acme", createdBy: "founder" },
    { actorId: "founder" },
  );
  await store.orgs.addMember(ORG, MEMBER, "member");
  await store.orgs.addMember(ORG, OTHER, "workspace_admin");
  return store;
}

let dbPath = "";

async function payloadOf(owner: string, id: string): Promise<string> {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db
      .prepare(
        "SELECT payload FROM saved_projects WHERE owner_id = ? AND id = ?",
      )
      .get(owner, id) as { payload: string } | undefined;
    assert.ok(row, "the project row exists");
    return row.payload;
  } finally {
    db.close();
  }
}

async function creatorOf(owner: string, id: string) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db
      .prepare(
        "SELECT created_by FROM saved_projects WHERE owner_id = ? AND id = ?",
      )
      .get(owner, id) as { created_by: string | null } | undefined;
    assert.ok(row, "the project row exists");
    return row.created_by;
  } finally {
    db.close();
  }
}

async function store_list() {
  return getPlatformStore().projectsFor(ORG).loadProjects();
}

const tenant = { params: Promise.resolve({ ownerId: ORG }) };
const projectParams = (projectId: string) => ({
  params: Promise.resolve({ ownerId: ORG, projectId }),
});

describe("the creator of a project, at the routes", () => {
  beforeEach(async () => {
    await closePlatformStore();
    dbPath = join(mkdtempSync(join(tmpdir(), "hx-creator-route-")), "p.db");
    vi.stubEnv("PLATFORM_DB_PATH", dbPath);
    vi.mocked(getToken).mockReset();
  });
  afterEach(async () => {
    await closePlatformStore();
    vi.unstubAllEnvs();
  });

  it("creating in an org records the session user, and ignores a creator in the body", async () => {
    await seed();
    signedInAs(MEMBER);
    const res = await TENANT_CREATE(
      send(
        "POST",
        `http://localhost/api/tenants/${ORG}/projects`,
        sample(P1, "p", BODY_CREATOR),
      ),
      tenant,
    );
    assert.equal(res.status, 201);
    assert.equal(await creatorOf(ORG, P1), MEMBER);
    // Nor is it kept in the stored payload or sent back on load.
    assert.ok(!(await payloadOf(ORG, P1)).includes("mallory"));
    const list = await store_list();
    assert.ok(!JSON.stringify(list).includes("mallory"));
  });

  it("creating through PUT in an org records the session user, and ignores a creator in the body", async () => {
    await seed();
    signedInAs(MEMBER);
    const res = await TENANT_PUT(
      send(
        "PUT",
        `http://localhost/api/tenants/${ORG}/projects/${P1}`,
        sample(P1, "p", BODY_CREATOR),
      ),
      projectParams(P1),
    );
    assert.equal(res.status, 201);
    assert.equal(await creatorOf(ORG, P1), MEMBER);
    assert.ok(!(await payloadOf(ORG, P1)).includes("mallory"));
  });

  it("an update by another member keeps the creator", async () => {
    await seed();
    signedInAs(MEMBER);
    await TENANT_CREATE(
      send("POST", `http://localhost/api/tenants/${ORG}/projects`, sample(P1)),
      tenant,
    );
    signedInAs(OTHER);
    const res = await TENANT_PUT(
      send(
        "PUT",
        `http://localhost/api/tenants/${ORG}/projects/${P1}`,
        sample(P1, "renamed", BODY_CREATOR),
      ),
      projectParams(P1),
    );
    assert.equal(res.status, 200);
    assert.equal(await creatorOf(ORG, P1), MEMBER);
    assert.ok(!(await payloadOf(ORG, P1)).includes("mallory"));
  });

  it("the bulk replace records the session user for new rows and keeps it for old ones", async () => {
    signedInAs(MEMBER);
    const put = (projects: unknown[]) =>
      ALIAS_BULK_PUT(
        send("PUT", "http://localhost/api/projects", { projects }),
      );
    assert.equal((await put([sample(P1, "p", BODY_CREATOR)])).status, 200);
    assert.equal(await creatorOf(MEMBER, P1), MEMBER);
    assert.equal(
      (await put([sample(P1, "again", BODY_CREATOR), sample(P2)])).status,
      200,
    );
    assert.equal(await creatorOf(MEMBER, P1), MEMBER);
    assert.equal(await creatorOf(MEMBER, P2), MEMBER);
    assert.ok(!(await payloadOf(MEMBER, P1)).includes("mallory"));
  });
});
