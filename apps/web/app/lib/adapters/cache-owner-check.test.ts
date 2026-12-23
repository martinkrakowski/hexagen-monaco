import { describe, it, vi, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";

const idb = vi.hoisted(() => ({ store: new Map<string, unknown>() }));
vi.mock("idb-keyval", () => ({
  get: vi.fn(async (key: string) => idb.store.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    idb.store.set(key, value);
  }),
  del: vi.fn(async (key: string) => {
    idb.store.delete(key);
  }),
  keys: vi.fn(async () => [...idb.store.keys()]),
  update: vi.fn(async (key: string, updater: (val: unknown) => unknown) => {
    idb.store.set(key, updater(idb.store.get(key)));
  }),
}));

import type { ChatPersistencePort, GovernanceEntry } from "@hexagen/local-llm";
import type { PersistedEditorWorkspace, SavedProject } from "@hexagen/shared";
import {
  CachedSavedProjectsAdapter,
  HttpSavedProjectsAdapter,
} from "./http-saved-projects.adapter";
import {
  CachedEditorWorkspaceAdapter,
  HttpEditorWorkspaceAdapter,
} from "./http-editor-workspace.adapter";
import {
  IDBEditorWorkspaceAdapter,
  LIFT_STAMP_KEY,
  WORKSPACE_KEY_PREFIX,
} from "./idb-editor-workspace.adapter";
import { IDBSavedProjectsAdapter } from "./idb-saved-projects.adapter";
import { OwnerCheckedChatPersistence } from "./owner-checked-chat-persistence.adapter";

const ALICE = "user-alice";
const BOB = "user-bob";
const ID = "11111111-1111-4111-8111-111111111111";

/** Who the session names now; null is signed out or unreachable. */
let user: string | null = ALICE;
const userId = async () => user;

beforeEach(() => {
  idb.store.clear();
  user = ALICE;
});

const project: SavedProject = {
  id: ID,
  name: "alice-shop",
  schemaVersion: 4,
  createdAt: 1,
  updatedAt: 1,
  formState: { systemName: "alice-shop" } as SavedProject["formState"],
  manifestYaml: "system: alice-shop\n",
};

/** A server that lists Alice's project until `status` is set. */
function projectsSetup() {
  const server = { status: 200 };
  const fetchImpl = (async () =>
    server.status === 200
      ? new Response(
          JSON.stringify({
            projects: [project],
            initialized: true,
            ownerId: ALICE,
          }),
        )
      : new Response(null, { status: server.status })) as typeof fetch;
  const cache = new IDBSavedProjectsAdapter();
  const open = () =>
    new CachedSavedProjectsAdapter(
      cache,
      new HttpSavedProjectsAdapter(fetchImpl, () => null),
      () => null,
      userId,
    );
  return { server, cache, open };
}

describe("saved projects: the cache owner is checked", () => {
  for (const status of [401, 503]) {
    it(`checks the cache owner before reading after a ${status}`, async () => {
      const { server, open } = projectsSetup();
      await open().loadProjects();
      server.status = status;
      user = status === 401 ? null : BOB;
      const loaded = await open().loadProjects();
      assert.equal(loaded.success, false);
    });
  }

  it("checks the cache owner before writing", async () => {
    const { server, cache, open } = projectsSetup();
    await open().loadProjects();
    server.status = 401;
    user = BOB;
    const port = open();
    await port.saveProjects([]);
    await port.updateProjectRecord(ID, (p) => ({ ...p, name: "bob" }));
    await port.deleteProjectRecord(ID);
    const kept = await cache.loadProjects();
    assert.ok(kept.success);
    assert.deepEqual(
      kept.value.map((p) => p.name),
      ["alice-shop"],
    );
  });

  it("keeps a signed-in user's own cache readable without the server", async () => {
    const { server, open } = projectsSetup();
    const tab = open();
    await tab.loadProjects();
    server.status = 503;
    user = null; // the session cannot be reached either
    const sameTab = await tab.loadProjects();
    assert.ok(sameTab.success);
    assert.equal(sameTab.value.length, 1);
    user = ALICE;
    const newTab = await open().loadProjects();
    assert.ok(newTab.success);
    assert.equal(newTab.value.length, 1);
  });
});

function workspace(text: string, updatedAt = 1000): PersistedEditorWorkspace {
  return {
    schemaVersion: 1,
    sessionId: ID,
    updatedAt,
    selectedFileId: null,
    files: { [text]: {} } as unknown as PersistedEditorWorkspace["files"],
    unpushed: false,
  };
}

async function workspaceSetup(status: number) {
  const cache = new IDBEditorWorkspaceAdapter();
  await cache.saveWorkspace(ID, workspace("alice"));
  await cache.setLiftStamp(ID, {
    ownerId: ALICE,
    rev: 1,
    syncedUpdatedAt: 1000,
    confirmed: true,
  });
  const server = { status };
  const fetchImpl = (async () =>
    new Response(null, { status: server.status })) as typeof fetch;
  const open = () =>
    new CachedEditorWorkspaceAdapter(
      cache,
      new HttpEditorWorkspaceAdapter(fetchImpl),
      () => null,
      userId,
      {
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
        errorWithException: () => {},
      },
    );
  return { cache, server, open };
}

describe("editor workspace: the cache owner is checked", () => {
  afterEach(() => vi.useRealTimers());

  for (const [who, name] of [
    [BOB, "a second sign-in"],
    [null, "a signed-out visitor"],
  ] as const) {
    it(`checks the owner before reading, replacing or discarding, for ${name}`, async () => {
      const { cache, open } = await workspaceSetup(404);
      user = who;
      const port = open();
      const loaded = await port.loadWorkspace(ID);
      assert.equal(loaded.success, who === BOB);
      if (loaded.success) assert.equal(loaded.value, null);
      const saved = await port.saveWorkspace(ID, workspace("bob", 2000));
      assert.equal(saved.success, false);
      await port.clearWorkspace(ID);
      assert.equal((await cache.getLiftStamp(ID))?.ownerId, ALICE);
      const kept = await cache.loadWorkspace(ID);
      assert.ok(kept.success);
      assert.deepEqual(kept.value, workspace("alice"));
    });
  }

  it("takes no save after an unconfirmed load until a confirmed one", async () => {
    const { cache, open } = await workspaceSetup(404);
    const port = open();
    user = null;
    assert.equal((await port.loadWorkspace(ID)).success, false);
    user = ALICE; // the session answers again, the editor is still empty
    const early = await port.saveWorkspace(ID, workspace("empty", 2000));
    assert.equal(early.success, false);
    const kept = await cache.loadWorkspace(ID);
    assert.ok(kept.success);
    assert.deepEqual(kept.value, workspace("alice"));
    assert.ok((await port.loadWorkspace(ID)).success);
    const later = await port.saveWorkspace(ID, workspace("alice-2", 3000));
    assert.equal(later.success, true);
  });

  it("keeps the owner's own copy usable without the server", async () => {
    const { server, open } = await workspaceSetup(503);
    const port = open();
    const loaded = await port.loadWorkspace(ID);
    assert.ok(loaded.success);
    assert.deepEqual(loaded.value, workspace("alice"));
    // The session ends while the tab is open: what it holds is still cached.
    server.status = 401;
    user = null;
    const saved = await port.saveWorkspace(ID, workspace("alice-2", 2000));
    assert.equal(saved.success, true);
  });
});

const entry = (id: string): GovernanceEntry =>
  ({ id, questionLabel: id, answer: id }) as GovernanceEntry;

function threadsSetup(cacheOwner: string | null = null) {
  const threads = new Map<string, GovernanceEntry[]>();
  const inner = {
    loadGovernanceThread: async (key: string) => ({
      success: true as const,
      value: threads.get(key) ?? [],
    }),
    saveGovernanceThread: async (key: string, entries: GovernanceEntry[]) => {
      threads.set(key, entries);
      return { success: true as const, value: undefined };
    },
    clearGovernanceThread: async (key: string) => {
      threads.delete(key);
      return { success: true as const, value: undefined };
    },
  } as unknown as ChatPersistencePort;
  const open = () =>
    new OwnerCheckedChatPersistence(inner, async () => cacheOwner, userId);
  return { threads, open };
}

async function read(port: ChatPersistencePort, key: string) {
  const result = await port.loadGovernanceThread(key);
  assert.ok(result.success);
  return result.value.map((e) => e.id);
}

describe("governance threads: the cache owner is checked", () => {
  it("checks the thread owner before reading, replacing or clearing", async () => {
    const { threads, open } = threadsSetup();
    await open().saveGovernanceThread("key", [entry("alice")]);
    for (const who of [BOB, null]) {
      user = who;
      const port = open();
      const loaded = await port.loadGovernanceThread("key");
      assert.equal(loaded.success, who === BOB);
      if (loaded.success) assert.deepEqual(loaded.value, []);
      const saved = await port.saveGovernanceThread("key", [entry("bob")]);
      assert.equal(saved.success, false);
      assert.equal((await port.clearGovernanceThread("key")).success, false);
    }
    assert.deepEqual(threads.get("key"), [entry("alice")]);
    user = ALICE;
    assert.deepEqual(await read(open(), "key"), ["alice"]);
  });

  it("takes no save after an unconfirmed load until a confirmed one", async () => {
    const { threads, open } = threadsSetup();
    const port = open();
    await port.saveGovernanceThread("key", [entry("alice")]);
    user = null;
    assert.equal((await port.loadGovernanceThread("key")).success, false);
    user = ALICE;
    const early = await port.saveGovernanceThread("key", [entry("new")]);
    assert.equal(early.success, false);
    assert.deepEqual(threads.get("key"), [entry("alice")]);
    assert.deepEqual(await read(port, "key"), ["alice"]);
    const later = await port.saveGovernanceThread("key", [entry("new")]);
    assert.equal(later.success, true);
  });

  it("keeps an older thread with the first cache owner", async () => {
    const cache = new IDBSavedProjectsAdapter();
    await cache.setCacheOwner(ALICE);
    await cache.setCacheOwner(BOB); // the second sign-in loads projects
    const threads = threadsSetup().threads;
    threads.set("unsaved-old", [entry("alice")]);
    const inner = {
      loadGovernanceThread: async (key: string) => ({
        success: true as const,
        value: threads.get(key) ?? [],
      }),
    } as unknown as ChatPersistencePort;
    const port = new OwnerCheckedChatPersistence(
      inner,
      () => cache.getFirstCacheOwner(),
      userId,
    );
    user = BOB;
    assert.deepEqual(await read(port, "unsaved-old"), []);
    user = ALICE;
    assert.deepEqual(await read(port, "unsaved-old"), ["alice"]);
  });

  it("checks an older thread against the saved-projects cache owner", async () => {
    const { threads, open } = threadsSetup(ALICE);
    threads.set("old", [entry("alice")]);
    user = BOB;
    assert.deepEqual(await read(open(), "old"), []);
    user = ALICE;
    assert.deepEqual(await read(open(), "old"), ["alice"]);
  });

  it("keeps a thread written with nobody signed in", async () => {
    const { open } = threadsSetup(ALICE);
    user = null;
    await open().saveGovernanceThread("key", [entry("local")]);
    assert.deepEqual(await read(open(), "key"), ["local"]);
  });
});

describe("project purge: the workspace owner is checked", () => {
  const WS_KEY = `${WORKSPACE_KEY_PREFIX}${ID}`;
  const CACHED = { files: "cached" };

  /** An inner purge that deletes what the browser adapter's purge does. */
  function purgeSetup(
    stampOwner: string | null,
    cacheOwner: string | null = null,
  ) {
    idb.store.set(WS_KEY, CACHED);
    idb.store.set(`hexagen:wizard-draft:${ID}`, "draft");
    idb.store.set(`hexagen:governance:${ID}-a`, [entry("g")]);
    idb.store.set(`hexagen:generation:${ID}-a`, "gen");
    if (stampOwner !== null) {
      idb.store.set(LIFT_STAMP_KEY, {
        [ID]: {
          ownerId: stampOwner,
          rev: 1,
          syncedUpdatedAt: 1,
          confirmed: true,
        },
      });
    }
    const hooks = { duringPurge: async () => {} };
    const inner = {
      loadGovernanceThread: async (key: string) => ({
        success: true as const,
        value: (idb.store.get(`hexagen:governance:${key}`) ??
          []) as GovernanceEntry[],
      }),
      saveGovernanceThread: async (key: string, entries: GovernanceEntry[]) => {
        idb.store.set(`hexagen:governance:${key}`, entries);
        return { success: true as const, value: undefined };
      },
      purgeProjectData: async (
        id: string,
        options?: { keepWorkspace?: boolean },
      ) => {
        await hooks.duringPurge();
        for (const key of [...idb.store.keys()]) {
          if (
            (key === `${WORKSPACE_KEY_PREFIX}${id}` &&
              options?.keepWorkspace !== true) ||
            key === `hexagen:wizard-draft:${id}` ||
            key.startsWith(`hexagen:governance:${id}-`) ||
            key.startsWith(`hexagen:generation:${id}-`)
          ) {
            idb.store.delete(key);
          }
        }
        return { success: true as const, value: undefined };
      },
    } as unknown as ChatPersistencePort;
    const port = new OwnerCheckedChatPersistence(
      inner,
      async () => cacheOwner,
      userId,
    );
    return { port, hooks };
  }

  it("keeps a workspace recorded for another sign-in", async () => {
    const { port } = purgeSetup(ALICE);
    user = BOB;
    const purged = await port.purgeProjectData(ID);
    assert.equal(purged.success, true);
    assert.equal(idb.store.has(WS_KEY), true);
    assert.deepEqual(idb.store.get(WS_KEY), CACHED);
    assert.equal(idb.store.has(`hexagen:wizard-draft:${ID}`), false);
    assert.equal(idb.store.has(`hexagen:governance:${ID}-a`), false);
    assert.equal(idb.store.has(`hexagen:generation:${ID}-a`), false);
  });

  it("keeps a workspace with a recorded owner when signed out", async () => {
    const { port } = purgeSetup(ALICE);
    user = null;
    await port.purgeProjectData(ID);
    assert.deepEqual(idb.store.get(WS_KEY), CACHED);
  });

  it("removes the workspace for the user it is recorded for", async () => {
    const { port } = purgeSetup(ALICE);
    await port.purgeProjectData(ID);
    assert.equal(idb.store.has(WS_KEY), false);
  });

  it("removes a workspace that has no recorded owner", async () => {
    const { port } = purgeSetup(null);
    user = BOB;
    await port.purgeProjectData(ID);
    assert.equal(idb.store.has(WS_KEY), false);
  });

  it("checks a workspace with no stamp against the cache owner", async () => {
    const other = purgeSetup(null, ALICE);
    user = BOB;
    await other.port.purgeProjectData(ID);
    assert.deepEqual(idb.store.get(WS_KEY), CACHED);

    const own = purgeSetup(null, ALICE);
    user = ALICE;
    await own.port.purgeProjectData(ID);
    assert.equal(idb.store.has(WS_KEY), false);
  });

  it("does not lose a workspace written while the purge runs", async () => {
    const { port, hooks } = purgeSetup(ALICE);
    user = BOB;
    hooks.duringPurge = async () => {
      idb.store.set(WS_KEY, { files: "newer" });
    };
    await port.purgeProjectData(ID);
    assert.deepEqual(idb.store.get(WS_KEY), { files: "newer" });
  });

  it("removes a workspace first written while the purge runs, when none was cached at the check", async () => {
    const { port, hooks } = purgeSetup(ALICE);
    idb.store.delete(WS_KEY);
    user = BOB;
    hooks.duringPurge = async () => {
      idb.store.set(WS_KEY, { files: "late" });
    };
    await port.purgeProjectData(ID);
    // Accepted: the check found nothing to keep, so the purge removes it.
    assert.equal(idb.store.has(WS_KEY), false);
  });

  it("puts back another sign-in's thread and keeps the workspace", async () => {
    const { port } = purgeSetup(ALICE);
    user = BOB;
    idb.store.set(`hexagen:governance-owner:${ID}-a`, ALICE);
    const purged = await port.purgeProjectData(ID);
    assert.equal(purged.success, true);
    assert.deepEqual(idb.store.get(WS_KEY), CACHED);
    assert.deepEqual(idb.store.get(`hexagen:governance:${ID}-a`), [entry("g")]);
  });
});
