import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import type { SavedProject } from "@hexagen/shared";
import {
  CachedSavedProjectsAdapter,
  HttpSavedProjectsAdapter,
} from "./http-saved-projects.adapter";
import {
  NO_LONGER_ALLOWED_MESSAGE,
  SHARED_DELETE_MESSAGE,
  SharedProjectsAdapter,
  VIEW_ONLY_MESSAGE,
} from "./shared-projects.adapter";

const project = (id: string): SavedProject => ({
  id,
  name: id,
  schemaVersion: 4,
  createdAt: 1,
  updatedAt: 1,
  formState: {},
  manifestYaml: "system: shop\n",
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ETag: '"rev:3"' },
  });

/** A server with one own project and one shared by "other". */
function setup(role: "read" | "write", tenantId: string | null = null) {
  const state = { revoked: false };
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (input: unknown, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push(`${method} ${String(input)}`);
    if (String(input).endsWith("/projects")) {
      return json({ projects: [project("mine")], ownerId: "me" });
    }
    if (state.revoked) return json({}, 403);
    if (method === "PUT") return json(JSON.parse(String(init?.body)));
    return json(project("theirs"));
  }) as unknown as typeof fetch;
  const cache = {
    loadProjects: vi.fn(async () => ({
      success: true as const,
      value: [] as SavedProject[],
    })),
    saveProjects: vi.fn(async (_projects: SavedProject[]) => ({
      success: true as const,
      value: undefined,
    })),
    createProjectRecord: vi.fn(),
    updateProjectRecord: vi.fn(),
    deleteProjectRecord: vi.fn(),
  };
  const adapter = new SharedProjectsAdapter(
    new CachedSavedProjectsAdapter(
      cache,
      new HttpSavedProjectsAdapter(fetchImpl, () => tenantId),
      () => tenantId,
      async () => "me",
    ),
    {
      listShared: async () => ({
        success: true,
        value: [
          {
            ownerId: "other",
            projectId: "theirs",
            role,
            granteeType: "user",
            granteeId: "me",
          },
        ],
      }),
    },
    (ownerId) => new HttpSavedProjectsAdapter(fetchImpl, () => ownerId),
    () => tenantId,
  );
  return { adapter, cache, calls, state };
}

const rename = (current: SavedProject) => ({ ...current, name: "renamed" });
const sharedUrl = "/api/tenants/other/projects/theirs";

describe("SharedProjectsAdapter", () => {
  it("lists shared projects after the user's own and keeps them out of the browser copy", async () => {
    const { adapter, cache } = setup("write");
    const loaded = await adapter.loadProjects();
    assert.ok(loaded.success);
    assert.deepEqual(
      loaded.value.map((p) => p.id),
      ["mine", "theirs"],
    );
    await adapter.saveProjects(loaded.value);
    for (const [saved] of cache.saveProjects.mock.calls) {
      assert.deepEqual(
        saved.map((p) => p.id),
        ["mine"],
      );
    }
    assert.equal(adapter.sharedAccess("theirs"), "write");
    assert.equal(adapter.sharedAccess("mine"), null);
    assert.equal(adapter.canDeleteProject("theirs"), false);
    assert.equal(adapter.projectSharing("theirs"), null);
  });

  it("adds nothing while an organisation is selected", async () => {
    const { adapter } = setup("write", "org-1");
    const loaded = await adapter.loadProjects();
    assert.ok(loaded.success);
    assert.deepEqual(
      loaded.value.map((p) => p.id),
      ["mine"],
    );
  });

  it("saves an edit at the owner's address, and reports the refusal once sharing stops", async () => {
    const { adapter, cache, calls, state } = setup("write");
    await adapter.loadProjects();
    const saved = await adapter.updateProjectRecord("theirs", rename);
    assert.ok(saved.success);
    assert.equal(calls.at(-1), `PUT ${sharedUrl}`);

    state.revoked = true;
    const refused = await adapter.updateProjectRecord("theirs", rename);
    assert.ok(!refused.success);
    assert.equal(refused.error.message, NO_LONGER_ALLOWED_MESSAGE);
    assert.equal(cache.updateProjectRecord.mock.calls.length, 0);
  });

  it("lets a viewer read, and writes and deletes nothing", async () => {
    const { adapter, calls } = setup("read");
    await adapter.loadProjects();
    const read = await adapter.updateProjectRecord("theirs", (same) => same);
    assert.ok(read.success);
    const edit = await adapter.updateProjectRecord("theirs", rename);
    assert.ok(!edit.success);
    assert.equal(edit.error.message, VIEW_ONLY_MESSAGE);
    const removal = await adapter.deleteProjectRecord("theirs");
    assert.ok(!removal.success);
    assert.equal(removal.error.message, SHARED_DELETE_MESSAGE);
    assert.deepEqual(
      calls.filter((call) => !call.startsWith("GET ")),
      [],
    );
  });
});
