import { describe, it, vi, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";

const idb = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  getDelay: null as (() => Promise<void>) | null,
}));
vi.mock("idb-keyval", () => ({
  get: vi.fn(async (key: string) => {
    if (idb.getDelay) await idb.getDelay();
    return idb.store.get(key);
  }),
  set: vi.fn(async (key: string, value: unknown) => {
    idb.store.set(key, value);
  }),
  del: vi.fn(async (key: string) => {
    idb.store.delete(key);
  }),
  update: vi.fn(async (key: string, updater: (val: unknown) => unknown) => {
    const current = idb.store.get(key);
    idb.store.set(key, updater(current));
  }),
}));

import { IDBEditorWorkspaceAdapter } from "./idb-editor-workspace.adapter";
import {
  CachedEditorWorkspaceAdapter,
  HttpEditorWorkspaceAdapter,
} from "./http-editor-workspace.adapter";
import type { LiftStamp } from "./idb-editor-workspace.adapter";
import type {
  PersistedEditorWorkspace,
  EditorWorkspaceConflictPort,
} from "@hexagen/shared";
import type { MockedFunction } from "vitest";

const WORKSPACE_KEY_PREFIX = "hexagen:workspace:";
const REMOTE_DEBOUNCE_MS = 1500;

const UUID = "11111111-1111-4111-8111-111111111111";
const BAD_ID = "has spaces!";

function makeWorkspace(
  updatedAt = 1000,
  sessionId = UUID,
  files: Record<string, unknown> = {},
): PersistedEditorWorkspace {
  return {
    schemaVersion: 1,
    sessionId,
    updatedAt,
    selectedFileId: null,
    files: files as PersistedEditorWorkspace["files"],
    unpushed: false,
  };
}

interface ServerDoc {
  payload: unknown;
  rev: number;
  updatedAt: number;
  projectId: string | null;
}

function makeServerFetch(
  store: Map<string, ServerDoc>,
  validProjects: Set<string> = new Set(),
): MockedFunction<typeof fetch> {
  let revCounter = 0;
  const parseRev = (header: string | null): number | null => {
    if (!header) return null;
    const trimmed = header.trim().replaceAll('"', "");
    const match = /^rev:(\d+)$/.exec(trimmed);
    return match ? Number(match[1]) : null;
  };
  const nextRev = () => {
    for (const doc of store.values())
      revCounter = Math.max(revCounter, doc.rev);
    return ++revCounter;
  };
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    const method = (init?.method ?? "GET").toUpperCase();
    const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(href);
    if (!match) return new Response("not found", { status: 404 });
    const id = match[2]!;

    if (method === "GET") {
      const doc = store.get(id);
      if (!doc) return new Response(null, { status: 404 });
      return new Response(
        JSON.stringify({
          kind: "workspace",
          id,
          projectId: doc.projectId,
          payload: doc.payload,
          updatedAt: doc.updatedAt,
        }),
        { status: 200, headers: { ETag: `"rev:${doc.rev}"` } },
      );
    }

    if (method === "PUT") {
      const body = JSON.parse(init?.body as string);
      const doc = store.get(id);
      const headers = new Headers(init?.headers);
      const ifMatch = parseRev(headers.get("If-Match"));
      const noneMatch = headers.get("If-None-Match");

      // Item 11: validate projectId.
      const projectId = body.projectId;
      if (
        projectId !== undefined &&
        projectId !== null &&
        !validProjects.has(projectId)
      ) {
        return new Response("project not found", { status: 400 });
      }

      if (noneMatch === "*" && doc) {
        return new Response("exists", {
          status: 412,
          headers: { ETag: `"rev:${doc.rev}"` },
        });
      }
      // Item 11: a 409 carries the stored revision, as the real route does since #856.
      if (ifMatch !== null) {
        if (!doc) return new Response("not found", { status: 404 });
        if (ifMatch !== doc.rev) {
          return new Response("conflict", {
            status: 409,
            headers: { ETag: `"rev:${doc.rev}"` },
          });
        }
        doc.payload = body.payload;
        doc.rev = nextRev();
        doc.updatedAt = Date.now();
        doc.projectId = body.projectId ?? null;
      } else if (!doc) {
        store.set(id, {
          payload: body.payload,
          rev: nextRev(),
          updatedAt: Date.now(),
          projectId: body.projectId ?? null,
        });
      } else {
        doc.payload = body.payload;
        doc.rev = nextRev();
        doc.updatedAt = Date.now();
        doc.projectId = body.projectId ?? null;
      }
      const d = store.get(id)!;
      return new Response(
        JSON.stringify({
          kind: "workspace",
          id,
          projectId: d.projectId,
          payload: d.payload,
          updatedAt: d.updatedAt,
        }),
        { status: 200, headers: { ETag: `"rev:${d.rev}"` } },
      );
    }

    if (method === "DELETE") {
      const doc = store.get(id);
      const headers = new Headers(init?.headers);
      const ifMatch = parseRev(headers.get("If-Match"));
      if (!doc) return new Response(null, { status: 404 });
      if (ifMatch !== null && ifMatch !== doc.rev) {
        return new Response("conflict", {
          status: 412,
          headers: { ETag: `"rev:${doc.rev}"` },
        });
      }
      store.delete(id);
      return new Response(null, { status: 204 });
    }
    return new Response("nope", { status: 500 });
  }) as unknown as MockedFunction<typeof fetch>;
}

function warnCollector() {
  const warns: string[] = [];
  const logger = {
    info: () => {},
    warn: (msg: string) => warns.push(msg),
    error: () => {},
    debug: () => {},
    errorWithException: () => {},
  };
  return { warns, logger };
}

interface TestAdapters {
  adapter: CachedEditorWorkspaceAdapter;
  cache: IDBEditorWorkspaceAdapter;
  remote: HttpEditorWorkspaceAdapter;
  fetchImpl: MockedFunction<typeof fetch>;
  warns: string[];
  logger: ReturnType<typeof warnCollector>["logger"];
  server: Map<string, ServerDoc>;
}

function makeAdapters(options?: {
  tenantId?: string | null;
  userId?: string | null;
  requestTimeoutMs?: number;
}): TestAdapters {
  const server = new Map<string, ServerDoc>();
  const fetchImpl = makeServerFetch(server, new Set([UUID]));
  const cache = new IDBEditorWorkspaceAdapter();
  const remote = new HttpEditorWorkspaceAdapter(
    fetchImpl,
    // One hour: these tests park requests past the 10 s waits on purpose. In
    // production a request ends after 8 s, so the 10 s overrun branches are
    // reached only by a hang in the cache or the user-id lookup.
    options?.requestTimeoutMs ?? 3_600_000,
  );
  const { warns, logger } = warnCollector();
  const tenantId = options?.tenantId !== undefined ? options.tenantId : null;
  const userId = options?.userId !== undefined ? options.userId : "user-1";
  const adapter = new CachedEditorWorkspaceAdapter(
    cache,
    remote,
    () => tenantId,
    () => Promise.resolve(userId),
    logger,
  );
  return { adapter, cache, remote, fetchImpl, warns, logger, server };
}

function putCallsOf(
  fetchImpl: MockedFunction<typeof fetch>,
): typeof fetchImpl.mock.calls {
  return fetchImpl.mock.calls.filter(
    (c) => (c[1]?.method ?? "GET").toUpperCase() === "PUT",
  );
}

function allMethodsOf(fetchImpl: MockedFunction<typeof fetch>): string[] {
  return fetchImpl.mock.calls.map((c) => (c[1]?.method ?? "GET").toUpperCase());
}

beforeEach(() => {
  idb.store.clear();
  idb.getDelay = null;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("CachedEditorWorkspaceAdapter lift", () => {
  it("first lift: PUT, then a confirming GET, and only then the stamp", async () => {
    const { adapter, cache, fetchImpl } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    const stampSpy = vi.spyOn(cache, "setLiftStamp");

    const result = await adapter.loadWorkspace(UUID);
    assert.ok(result.success && result.value);
    assert.equal(result.value!.updatedAt, 1000);

    const methods = allMethodsOf(fetchImpl);
    assert.deepEqual(methods, ["GET", "PUT", "GET"]);
    // Two stamp writes: confirmed:false after PUT, confirmed:true after GET.
    assert.equal(stampSpy.mock.calls.length, 2, "stamp written twice");
    assert.equal((stampSpy.mock.calls[0]![1] as LiftStamp).confirmed, false);
    assert.equal((stampSpy.mock.calls[1]![1] as LiftStamp).confirmed, true);
    assert.ok(
      stampSpy.mock.invocationCallOrder[1] >
        fetchImpl.mock.invocationCallOrder[2],
      "confirmed stamp after confirming GET",
    );

    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp);
    assert.equal(stamp!.ownerId, "user-1");
    assert.equal(stamp!.rev, 1);
  });

  it("a document with a stamp is not lifted again", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 7,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 7, updatedAt: 1000, projectId: UUID });

    await adapter.loadWorkspace(UUID);
    await adapter.loadWorkspace(UUID);

    const methods = allMethodsOf(fetchImpl);
    assert.deepEqual(methods, ["GET", "GET"]);
    assert.equal(
      putCallsOf(fetchImpl).length,
      0,
      "no PUT on a stamped document",
    );
  });

  it("a failed PUT leaves no stamp and the next load retries", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));

    let putAttempts = 0;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "GET") {
          const doc = server.get(id);
          if (!doc) return new Response(null, { status: 404 });
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: doc.projectId,
              payload: doc.payload,
              updatedAt: doc.updatedAt,
            }),
            { status: 200, headers: { ETag: `"rev:${doc.rev}"` } },
          );
        }
        if (method === "PUT") {
          putAttempts++;
          if (putAttempts <= 2)
            return new Response("server error", { status: 500 });
          const body = JSON.parse(init?.body as string);
          server.set(id, {
            payload: body.payload,
            rev: 1,
            updatedAt: Date.now(),
            projectId: body.projectId ?? null,
          });
          const d = server.get(id)!;
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: d.projectId,
              payload: d.payload,
              updatedAt: d.updatedAt,
            }),
            { status: 200, headers: { ETag: `"rev:${d.rev}"` } },
          );
        }
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.loadWorkspace(UUID);
    assert.equal(await cache.getLiftStamp(UUID), null);
    assert.ok(warns.some((w) => /lift PUT failed/.test(w)));

    await adapter.loadWorkspace(UUID);
    assert.equal(await cache.getLiftStamp(UUID), null);

    await adapter.loadWorkspace(UUID);
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp written once PUT succeeds");
  });

  it("a failed confirming GET leaves an unconfirmed stamp and the next load retries", async () => {
    const { adapter, cache, fetchImpl, warns } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));

    let afterPut = false;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "PUT") {
          afterPut = true;
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: UUID,
              payload: {},
              updatedAt: 1000,
            }),
            { status: 200, headers: { ETag: '"rev:1"' } },
          );
        }
        if (method === "GET" && afterPut) {
          return new Response("server error", { status: 500 });
        }
        return new Response(null, { status: 404 });
      },
    );

    await adapter.loadWorkspace(UUID);
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp written with confirmed:false");
    assert.equal(stamp!.confirmed, false, "unconfirmed after failed confirm");
    assert.ok(warns.some((w) => /confirm/.test(w)));
  });

  it("a confirming GET that returns a different rev leaves an unconfirmed stamp", async () => {
    const { adapter, cache, fetchImpl, warns } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));

    let afterPut = false;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "PUT") {
          afterPut = true;
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: UUID,
              payload: {},
              updatedAt: 1000,
            }),
            { status: 200, headers: { ETag: '"rev:1"' } },
          );
        }
        if (method === "GET" && afterPut) {
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: UUID,
              payload: {},
              updatedAt: 1000,
            }),
            { status: 200, headers: { ETag: '"rev:2"' } },
          );
        }
        return new Response(null, { status: 404 });
      },
    );

    await adapter.loadWorkspace(UUID);
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(
      stamp && stamp.confirmed === false,
      "unconfirmed after rev mismatch",
    );
    assert.ok(warns.some((w) => /rev mismatch/.test(w)));
  });

  it("a confirming GET that returns a different payload leaves an unconfirmed stamp", async () => {
    const { adapter, cache, fetchImpl, warns } = makeAdapters();
    const ws = makeWorkspace(1000, UUID, {
      "a.ts": { content: "hello", isNew: true, dirty: false, updatedAt: 1000 },
    });
    await cache.saveWorkspace(UUID, ws);

    let afterPut = false;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "PUT") {
          afterPut = true;
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: UUID,
              payload: {},
              updatedAt: 1000,
            }),
            { status: 200, headers: { ETag: '"rev:1"' } },
          );
        }
        if (method === "GET" && afterPut) {
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: UUID,
              payload: { different: true },
              updatedAt: 1000,
            }),
            { status: 200, headers: { ETag: '"rev:1"' } },
          );
        }
        return new Response(null, { status: 404 });
      },
    );

    await adapter.loadWorkspace(UUID);
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(
      stamp && stamp.confirmed === false,
      "unconfirmed after payload mismatch",
    );
    assert.ok(warns.some((w) => /payload mismatch/.test(w)));
  });

  it("the lift is a create-only write", async () => {
    const { adapter, cache, fetchImpl } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));

    await adapter.loadWorkspace(UUID);

    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 1, "one PUT for the lift");
    const headers = new Headers(puts[0]![1]!.headers);
    assert.equal(headers.get("If-None-Match"), "*", "create-only header");
    assert.equal(headers.get("If-Match"), null, "no If-Match on lift");
  });

  it("a lift that finds a copy created elsewhere does not overwrite it", async () => {
    const { adapter, cache, fetchImpl, warns } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));

    // Simulate a race: GET sees no document (404), but by the time the
    // create-only PUT lands, another device has created it (412).
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET") return new Response(null, { status: 404 });
        if (method === "PUT") {
          const headers = new Headers(init?.headers);
          if (headers.get("If-None-Match") === "*") {
            return new Response("exists", {
              status: 412,
              headers: { ETag: '"rev:1"' },
            });
          }
        }
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.loadWorkspace(UUID);

    assert.ok(warns.some((w) => /created elsewhere before the lift/.test(w)));
    assert.equal(await cache.getLiftStamp(UUID), null, "no stamp on conflict");

    // Item 10(b/c): conflict record + browser copy preserved + id paused.
    const rec = await cache.getConflicts();
    assert.ok(rec && rec.count === 1);
    assert.equal(rec!.last[0]!.where, "lift");
    assert.equal(rec!.last[0]!.stampRev, null);
    assert.equal(rec!.last[0]!.serverRev, 1);

    // Browser copy byte-identical (no overwrite).
    const after = await cache.loadWorkspace(UUID);
    assert.ok(after.success && after.value);
    assert.deepEqual(
      after.value,
      makeWorkspace(1000),
      "browser copy unchanged",
    );

    // A following save sends nothing (paused).
    const beforePuts = putCallsOf(fetchImpl).length;
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(
      putCallsOf(fetchImpl).length,
      beforePuts,
      "no PUT while paused",
    );
  });

  it("the lift never deletes or rewrites the browser copy", async () => {
    const { adapter, cache, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    const original = JSON.parse(JSON.stringify(ws));

    await adapter.loadWorkspace(UUID);

    const after = await cache.loadWorkspace(UUID);
    assert.ok(after.success && after.value);
    assert.deepEqual(after.value, original, "cache unchanged after lift");
    assert.ok(
      idb.store.has(WORKSPACE_KEY_PREFIX + UUID),
      "workspace key still in store after lift",
    );
  });
});

describe("CachedEditorWorkspaceAdapter save + AM rules", () => {
  it("after a read, the next save sends If-Match with that rev", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(2000);
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 2000, projectId: UUID });

    await adapter.loadWorkspace(UUID);
    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 1, "exactly one PUT");
    const init = puts[0]![1]!;
    const headers = new Headers(init.headers);
    assert.equal(headers.get("If-Match"), '"rev:5"', "If-Match from stamp rev");
  });

  it("a 409 on save: one PUT, a warning, local edits kept, no further PUT until next load", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    const ws = makeWorkspace(2000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 2000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 2000, projectId: UUID });

    await adapter.loadWorkspace(UUID);

    server.get(UUID)!.rev = 9; // server moved
    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.equal(putCallsOf(fetchImpl).length, 1, "exactly one PUT");
    assert.ok(warns.some((w) => /save conflict/.test(w)));

    const cacheAfter = await cache.loadWorkspace(UUID);
    assert.ok(cacheAfter.success && cacheAfter.value);
    assert.equal(cacheAfter.value!.updatedAt, 3000, "local edits kept");

    await adapter.saveWorkspace(UUID, makeWorkspace(4000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(
      putCallsOf(fetchImpl).length,
      1,
      "no further PUT while paused",
    );
  });

  it("a 409 on save carries the stored revision: it is logged and recorded", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    const ws = makeWorkspace(2000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 2000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 2000, projectId: UUID });

    await adapter.loadWorkspace(UUID);

    server.get(UUID)!.rev = 9; // server moved
    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.equal(putCallsOf(fetchImpl).length, 1, "exactly one PUT");

    const rec = await cache.getConflicts();
    assert.ok(rec && rec.count === 1);
    assert.equal(rec!.last[0]!.where, "save");
    assert.equal(rec!.last[0]!.stampRev, 5);
    assert.equal(rec!.last[0]!.serverRev, 9);

    assert.ok(
      warns.some((w) => /save conflict: one PUT, server rev=9/.test(w)),
    );

    await adapter.saveWorkspace(UUID, makeWorkspace(4000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(
      putCallsOf(fetchImpl).length,
      1,
      "no further PUT while paused",
    );
  });

  it("a 409 on save with no ETag: the stored revision is unknown", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    const ws = makeWorkspace(2000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 2000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 2000, projectId: UUID });

    await adapter.loadWorkspace(UUID);

    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "GET") {
          const doc = server.get(id);
          if (!doc) return new Response(null, { status: 404 });
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: doc.projectId,
              payload: doc.payload,
              updatedAt: doc.updatedAt,
            }),
            { status: 200, headers: { ETag: `"rev:${doc.rev}"` } },
          );
        }
        if (method === "PUT") return new Response("conflict", { status: 409 });
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.equal(putCallsOf(fetchImpl).length, 1, "exactly one PUT");

    const rec = await cache.getConflicts();
    assert.ok(rec && rec.count === 1);
    assert.equal(rec!.last[0]!.where, "save");
    assert.equal(rec!.last[0]!.stampRev, 5);
    assert.equal(rec!.last[0]!.serverRev, null);

    assert.ok(
      warns.some((w) => /save conflict: one PUT, server rev=unknown/.test(w)),
    );
  });

  it("a payload over 2,000,000 characters is not sent, logged, save succeeds", async () => {
    const { adapter, cache, fetchImpl, warns } = makeAdapters();
    const big = makeWorkspace(1000);
    big.files["big.txt"] = {
      content: "x".repeat(2_000_001),
      isNew: true,
      dirty: false,
      updatedAt: 1000,
    } as never;

    const result = await adapter.saveWorkspace(UUID, big);
    assert.ok(result.success);
    assert.ok(warns.some((w) => /not saved to the server: payload/.test(w)));
    assert.equal(
      putCallsOf(fetchImpl).length,
      0,
      "no PUT for oversized payload",
    );
  });

  it("a 413 from the server: size logged, save still succeeds", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 1,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID);

    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "PUT") return new Response("too large", { status: 413 });
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        return new Response(
          JSON.stringify({
            kind: "workspace",
            id,
            projectId: UUID,
            payload: {},
            updatedAt: 1000,
          }),
          { status: 200, headers: { ETag: '"rev:1"' } },
        );
      },
    );

    const result = await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    assert.ok(result.success, "413 does not fail the save");
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.ok(warns.some((w) => /not saved to the server: payload/.test(w)));
  });

  it("a save before any successful load sends nothing", async () => {
    const { adapter, cache, fetchImpl } = makeAdapters();
    const result = await adapter.saveWorkspace(UUID, makeWorkspace(1000));
    assert.ok(result.success);
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(
      putCallsOf(fetchImpl).length,
      0,
      "no PUT without a prior load",
    );
  });

  it("a save for a stamped document with no load in this page session sends If-Match of the stamped rev", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 1, "one PUT");
    const headers = new Headers(puts[0]![1]!.headers);
    assert.equal(headers.get("If-Match"), '"rev:5"', "If-Match from stamp rev");
  });
});

describe("CachedEditorWorkspaceAdapter AM2 conflict resolution", () => {
  it("clean cache, server moved: server value returned and written to cache", async () => {
    const { adapter, cache, server } = makeAdapters();
    const oldWs = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, oldWs);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    const newWs = makeWorkspace(2000);
    server.set(UUID, {
      payload: newWs,
      rev: 9,
      updatedAt: 2000,
      projectId: UUID,
    });

    const result = await adapter.loadWorkspace(UUID);
    assert.ok(result.success && result.value);
    assert.equal(result.value!.updatedAt, 2000, "returns server value");

    const after = await cache.loadWorkspace(UUID);
    assert.ok(after.success && after.value);
    assert.equal(after.value!.updatedAt, 2000, "cache overwritten");
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp && stamp.rev === 9);
  });

  it("dirty cache, server not moved: one PUT with If-Match of stamped rev, then confirming GET, then stamp", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    // Cache has UPDATED entry (2000); stamp synced to old (1000).
    const dirtyWs = makeWorkspace(2000);
    await cache.saveWorkspace(UUID, dirtyWs);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    // Server has the OLD payload at the same rev (server hasn't moved).
    const oldWs = makeWorkspace(1000);
    server.set(UUID, {
      payload: oldWs,
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID); // triggers catchUp during load

    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 1, "one catch-up PUT during load");
    const init = puts[0]![1]!;
    const headers = new Headers(init.headers);
    assert.equal(headers.get("If-Match"), '"rev:5"', "If-Match from stamp rev");

    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp updated after catch-up");
    if (stamp) {
      assert.equal(stamp.rev, 6, "new rev from PUT ETag");
      assert.equal(stamp.syncedUpdatedAt, 2000, "syncedUpdatedAt from cache");
      assert.equal(stamp.confirmed, true, "confirmed after GET");
    }
  });

  it("catch-up whose confirming GET fails is stamped unconfirmed, and the next save carries the new revision", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const dirtyWs = makeWorkspace(2000);
    await cache.saveWorkspace(UUID, dirtyWs);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });

    // Load: dirty (2000 != 1000) + not moved (5 == 5) → catchUp.
    // Override the confirming GET to fail.
    let getAfterPut = false;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "GET" && getAfterPut) {
          getAfterPut = false;
          return new Response("server error", { status: 500 });
        }
        if (method === "GET") {
          const doc = server.get(id);
          if (!doc) return new Response(null, { status: 404 });
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: doc.projectId,
              payload: doc.payload,
              updatedAt: doc.updatedAt,
            }),
            { status: 200, headers: { ETag: `"rev:${doc.rev}"` } },
          );
        }
        if (method === "PUT") {
          getAfterPut = true;
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: UUID,
              payload: dirtyWs,
              updatedAt: 2000,
            }),
            { status: 200, headers: { ETag: '"rev:6"' } },
          );
        }
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.loadWorkspace(UUID);

    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp written after catchUp PUT");
    assert.equal(stamp!.rev, 6, "rev from PUT");
    assert.equal(stamp!.confirmed, false, "unconfirmed (GET failed)");

    // Next save should carry rev 6 (from the stamp).
    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    const puts = putCallsOf(fetchImpl);
    const lastPut = puts[puts.length - 1]!;
    const headers = new Headers(lastPut[1]!.headers);
    assert.equal(headers.get("If-Match"), '"rev:6"', "next save carries rev 6");
  });

  it("catch-up that loses a race is recorded as a load conflict and pauses", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    const dirtyWs = makeWorkspace(2000);
    await cache.saveWorkspace(UUID, dirtyWs);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    const cleanWs = makeWorkspace(1000);
    server.set(UUID, {
      payload: cleanWs,
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });

    // GET returns rev 5 (server hasn't moved yet); PUT 409s because the
    // server raced ahead to rev 7 between the GET and the PUT.
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "GET") {
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: UUID,
              payload: cleanWs,
              updatedAt: 1000,
            }),
            { status: 200, headers: { ETag: '"rev:5"' } },
          );
        }
        if (method === "PUT") {
          return new Response("conflict", {
            status: 409,
            headers: { ETag: '"rev:7"' },
          });
        }
        if (method === "DELETE") return new Response(null, { status: 204 });
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.loadWorkspace(UUID);

    const rec = await cache.getConflicts();
    assert.ok(rec);
    assert.equal(rec.count, 1);
    assert.equal(rec.last[0]!.where, "load");
    assert.equal(rec.last[0]!.stampRev, 5);
    assert.equal(rec.last[0]!.serverRev, 7);
    assert.ok(
      warns.some((w) => /catch-up PUT failed/.test(w)),
      "warning logged",
    );
  });

  it("a 503 on the catch-up PUT records no conflict, does not pause, and the next save still sends If-Match of the stamp's rev", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    const dirtyWs = makeWorkspace(2000);
    await cache.saveWorkspace(UUID, dirtyWs);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });

    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "GET") {
          const doc = server.get(id);
          if (!doc) return new Response(null, { status: 404 });
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: doc.projectId,
              payload: doc.payload,
              updatedAt: doc.updatedAt,
            }),
            { status: 200, headers: { ETag: `"rev:${doc.rev}"` } },
          );
        }
        if (method === "PUT")
          return new Response("server error", { status: 503 });
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.loadWorkspace(UUID);

    const rec = await cache.getConflicts();
    assert.equal(rec, null, "no conflict recorded for a 503");
    assert.ok(
      warns.some((w) => /catch-up PUT failed/.test(w)),
      "warning logged",
    );

    // A later save still sends a PUT with If-Match of the stamp's rev (not
    // paused): exactly one MORE PUT than before the save, and that PUT's body
    // carries the newly saved workspace.
    const putsBeforeSave = putCallsOf(fetchImpl).length;
    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    const puts = putCallsOf(fetchImpl);
    assert.equal(
      puts.length,
      putsBeforeSave + 1,
      "exactly one more PUT after the save",
    );
    const lastPut = puts[puts.length - 1]!;
    const headers = new Headers(lastPut[1]!.headers);
    assert.equal(
      headers.get("If-Match"),
      '"rev:5"',
      "If-Match carries stamp rev",
    );
    const putBody = JSON.parse(String(lastPut[1]!.body)) as {
      payload: { updatedAt: number };
    };
    assert.equal(
      putBody.payload.updatedAt,
      3000,
      "the last PUT carries the newly saved workspace",
    );

    // The stamp is not changed by the failed PUT.
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp preserved across the failed PUT");
    assert.equal(stamp!.rev, 5);
    assert.equal(stamp!.confirmed, true);
  });

  it("a 412 on the catch-up PUT is recorded as a conflict today", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const dirtyWs = makeWorkspace(2000);
    await cache.saveWorkspace(UUID, dirtyWs);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });

    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET") {
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id: UUID,
              projectId: UUID,
              payload: makeWorkspace(1000),
              updatedAt: 1000,
            }),
            { status: 200, headers: { ETag: '"rev:5"' } },
          );
        }
        if (method === "PUT") {
          return new Response("conflict", {
            status: 412,
            headers: { ETag: '"rev:9"' },
          });
        }
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.loadWorkspace(UUID);

    const rec = await cache.getConflicts();
    assert.ok(rec && rec.count === 1, "conflict recorded for a 412");
    assert.equal(rec!.last[0]!.where, "load");
    assert.equal(rec!.last[0]!.stampRev, 5);
    assert.equal(rec!.last[0]!.serverRev, 9);
  });

  it("dirty cache, server moved: no PUT, no cache write, warning, next save sends nothing", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    const oldWs = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, oldWs);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    const newWs = { ...oldWs, updatedAt: 2000 };
    server.set(UUID, {
      payload: newWs,
      rev: 9,
      updatedAt: 2000,
      projectId: UUID,
    });
    await cache.saveWorkspace(UUID, makeWorkspace(3000));

    await adapter.loadWorkspace(UUID);

    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT on dirty+moved");
    assert.ok(warns.some((w) => /conflict/.test(w)));

    // Item 10(b): conflict record with both revs.
    const rec = await cache.getConflicts();
    assert.ok(rec && rec.count === 1);
    assert.equal(rec!.last[0]!.where, "load");
    assert.equal(rec!.last[0]!.stampRev, 5);
    assert.equal(rec!.last[0]!.serverRev, 9, "load server rev");

    const after = await cache.loadWorkspace(UUID);
    assert.ok(after.success && after.value);
    assert.equal(after.value!.updatedAt, 3000, "local cache preserved");

    // Item 17: actually perform the save and advance timers.
    await adapter.saveWorkspace(UUID, makeWorkspace(3100));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(
      putCallsOf(fetchImpl).length,
      0,
      "next save sends nothing while paused",
    );
  });

  it("no stamp + 200: conflict when cache differs from server", async () => {
    const { adapter, cache, server, warns } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    const newWs = makeWorkspace(2000);
    server.set(UUID, {
      payload: newWs,
      rev: 3,
      updatedAt: 2000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID);
    assert.equal(await cache.getLiftStamp(UUID), null);
    assert.ok(warns.some((w) => /no stamp, cache differs/.test(w)));
  });

  it("no stamp + 200: clean (stamp written, no PUT) when payloads equal", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    server.set(UUID, { payload: ws, rev: 3, updatedAt: 1000, projectId: UUID });

    await adapter.loadWorkspace(UUID);
    assert.ok(await cache.getLiftStamp(UUID), "stamp written");
    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT when payloads equal");
  });
});

describe("CachedEditorWorkspaceAdapter Item 8: unconfirmed stamp", () => {
  it("an unconfirmed stamp and a moved server: the browser copy is kept and a conflict is recorded", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: false,
    });
    server.set(UUID, {
      payload: makeWorkspace(2000),
      rev: 9,
      updatedAt: 2000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID);

    const rec = await cache.getConflicts();
    assert.ok(rec && rec.count === 1, "one conflict recorded");
    assert.equal(rec!.last[0]!.where, "load");
    assert.equal(rec!.last[0]!.stampRev, 5);
    assert.equal(rec!.last[0]!.serverRev, 9);
    assert.ok(warns.some((w) => /unconfirmed stamp/.test(w)));
    assert.ok(warns.some((w) => /conflict/.test(w)));
    // Browser copy preserved.
    const after = await cache.loadWorkspace(UUID);
    assert.ok(after.success && after.value);
    assert.equal(after.value!.updatedAt, 1000);
  });
});

describe("CachedEditorWorkspaceAdapter Item 9: deleted-elsewhere", () => {
  it("a deleted-elsewhere with an own clean stamp does not lift", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    // Server has no document (404).

    await adapter.loadWorkspace(UUID);

    assert.equal(
      putCallsOf(fetchImpl).length,
      0,
      "no lift on deleted-elsewhere",
    );
    assert.ok(warns.some((w) => /deleted on another device/.test(w)));
    const rec = await cache.getConflicts();
    assert.ok(rec && rec.count === 1, "conflict recorded");
    assert.equal(rec!.last[0]!.where, "deleted-elsewhere");
    // Cache and stamp preserved.
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp preserved");
    const after = await cache.loadWorkspace(UUID);
    assert.ok(after.success && after.value);
    assert.deepEqual(after.value, ws, "cache entry byte-identical");

    // A following save sends nothing (paused).
    const beforePuts = putCallsOf(fetchImpl).length;
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(
      putCallsOf(fetchImpl).length,
      beforePuts,
      "no PUT while paused",
    );
  });
});

describe("CachedEditorWorkspaceAdapter tenant + auth", () => {
  it("signed out: only cache is read/written, no /documents request", async () => {
    const { adapter, cache, fetchImpl, warns } = makeAdapters({ userId: null });
    await cache.saveWorkspace(UUID, makeWorkspace(1000));

    const result = await adapter.loadWorkspace(UUID);
    assert.ok(result.success && result.value);
    assert.equal(fetchImpl.mock.calls.length, 0);

    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(fetchImpl.mock.calls.length, 0, "no fetch after timers");

    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    await adapter.clearWorkspace(UUID);
    assert.equal(fetchImpl.mock.calls.length, 0, "no DELETE when signed out");
    assert.equal(warns.length, 0);
  });

  it("offline (every fetch rejects): only the cache is read and written", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network");
    }) as unknown as MockedFunction<typeof fetch>;
    const cache = new IDBEditorWorkspaceAdapter();
    const remote = new HttpEditorWorkspaceAdapter(fetchImpl);
    const { warns, logger } = warnCollector();
    const adapter = new CachedEditorWorkspaceAdapter(
      cache,
      remote,
      () => null,
      () => Promise.resolve("user-1"),
      logger,
    );

    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    const result = await adapter.loadWorkspace(UUID);
    assert.ok(result.success && result.value);
    assert.equal(fetchImpl.mock.calls.length, 1);
    assert.equal(warns.length, 0, "no warning surfaced to editor");
  });

  it("a 401 from the server falls back to the cache", async () => {
    const fetchImpl = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET") return new Response(null, { status: 401 });
        return new Response(null, { status: 500 });
      },
    ) as unknown as MockedFunction<typeof fetch>;
    const cache = new IDBEditorWorkspaceAdapter();
    const remote = new HttpEditorWorkspaceAdapter(fetchImpl);
    const { warns, logger } = warnCollector();
    const adapter = new CachedEditorWorkspaceAdapter(
      cache,
      remote,
      () => null,
      () => Promise.resolve("user-1"),
      logger,
    );

    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    const result = await adapter.loadWorkspace(UUID);
    assert.ok(result.success && result.value);
    assert.equal(result.value!.updatedAt, 1000, "cache returned on 401");
  });

  it("org tenant: every call goes to the cache and no request is made", async () => {
    const { adapter, cache, fetchImpl } = makeAdapters({ tenantId: "org-1" });
    await cache.saveWorkspace(UUID, makeWorkspace(1000));

    const loadResult = await adapter.loadWorkspace(UUID);
    assert.ok(loadResult.success && loadResult.value);
    assert.equal(fetchImpl.mock.calls.length, 0, "no fetch for org");

    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(
      fetchImpl.mock.calls.length,
      0,
      "no fetch on org save after timers",
    );

    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    await adapter.clearWorkspace(UUID);
    assert.equal(fetchImpl.mock.calls.length, 0, "no DELETE for org");
  });
});

describe("CachedEditorWorkspaceAdapter id validation", () => {
  it("an id that fails the pattern is skipped with a log and no request", async () => {
    const { adapter, cache, fetchImpl, warns } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));

    await adapter.loadWorkspace(BAD_ID);
    assert.equal(fetchImpl.mock.calls.length, 0);
    assert.ok(warns.some((w) => /skipped/.test(w)));
  });

  it("a non-UUID id is skipped with a log and no request", async () => {
    const { adapter, cache, fetchImpl, warns } = makeAdapters();
    await cache.saveWorkspace(
      "valid-kebab-id",
      makeWorkspace(1000, "valid-kebab-id"),
    );

    await adapter.loadWorkspace("valid-kebab-id");
    assert.equal(fetchImpl.mock.calls.length, 0);
    assert.ok(warns.some((w) => /skipped/.test(w)));
  });
});

describe("CachedEditorWorkspaceAdapter debounce", () => {
  it("five saves 300 ms apart produce one PUT, 1500 ms after the last", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 1, updatedAt: 1000, projectId: UUID });

    await adapter.loadWorkspace(UUID);

    for (let i = 1; i <= 5; i++) {
      await adapter.saveWorkspace(UUID, makeWorkspace(1000 + i * 100));
      await vi.advanceTimersByTimeAsync(300);
    }

    assert.equal(
      putCallsOf(fetchImpl).length,
      0,
      "no PUT before debounce window",
    );
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCallsOf(fetchImpl).length, 1, "one PUT after debounce");
  });
});

describe("CachedEditorWorkspaceAdapter clearWorkspace", () => {
  it("deletes cache entry, stamp and server copy, in that order", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 1,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.clearWorkspace(UUID);

    const methods = allMethodsOf(fetchImpl);
    assert.deepEqual(methods, ["DELETE"]);
    const deleteInit = fetchImpl.mock.calls[0]![1]!;
    const deleteHeaders = new Headers(deleteInit.headers);
    assert.equal(
      deleteHeaders.get("If-Match"),
      '"rev:1"',
      "conditional DELETE with stamp rev",
    );
    const cacheAfter = await cache.loadWorkspace(UUID);
    assert.equal(
      cacheAfter.success && cacheAfter.value,
      null,
      "cache entry gone",
    );
    assert.equal(await cache.getLiftStamp(UUID), null, "stamp gone");
    assert.equal(server.has(UUID), false);
  });

  it("without a stamp makes no DELETE request", async () => {
    const { adapter, cache, fetchImpl } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));

    await adapter.clearWorkspace(UUID);

    const deleteCalls = fetchImpl.mock.calls.filter(
      (c) => (c[1]?.method ?? "GET").toUpperCase() === "DELETE",
    );
    assert.equal(deleteCalls.length, 0, "no DELETE without a stamp");
    assert.equal(await cache.getLiftStamp(UUID), null, "no stamp to remove");
  });
});

describe("CachedEditorWorkspaceAdapter foreign stamp", () => {
  it("the foreign stamp (another user) is not lifted and not deleted", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "other-user",
      rev: 9,
      syncedUpdatedAt: 500,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 9, updatedAt: 500, projectId: UUID });

    await adapter.loadWorkspace(UUID);

    assert.equal(putCallsOf(fetchImpl).length, 0, "no lift with foreign stamp");
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(
      stamp && stamp.ownerId === "other-user",
      "foreign stamp preserved",
    );
  });
});

describe("CachedEditorWorkspaceAdapter AM5 error containment", () => {
  it("a 429 error never surfaces to the editor on load or save", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET") return new Response(null, { status: 429 });
      if (method === "PUT") return new Response(null, { status: 429 });
      return new Response(null, { status: 429 });
    }) as unknown as MockedFunction<typeof fetch>;
    const cache = new IDBEditorWorkspaceAdapter();
    const remote = new HttpEditorWorkspaceAdapter(fetchImpl);
    const { warns, logger } = warnCollector();
    const adapter = new CachedEditorWorkspaceAdapter(
      cache,
      remote,
      () => null,
      () => Promise.resolve("user-1"),
      logger,
    );

    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    const result = await adapter.loadWorkspace(UUID);
    assert.ok(result.success && result.value, "429 load returns cache");
    assert.equal(result.value!.updatedAt, 1000);

    const saveResult = await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    assert.ok(saveResult.success, "429 save does not surface error");
  });
});

describe("CachedEditorWorkspaceAdapter Item 6: pause + timer", () => {
  it("a timer armed before a load that finds a conflict sends nothing", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const oldWs = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, oldWs);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: oldWs,
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID); // seeds rev 5
    await adapter.saveWorkspace(UUID, makeWorkspace(2000)); // timer armed

    // Server moves to rev 6 (another device).
    server.set(UUID, {
      payload: oldWs,
      rev: 6,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID); // conflict: dirty + moved → pause, cancel timer

    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT after conflict");
    assert.equal(server.get(UUID)!.rev, 6, "server still rev 6");
  });

  it("a timer armed under the personal tenant sends nothing after a switch to an organisation", async () => {
    const server = new Map<string, ServerDoc>();
    const calls: string[] = [];
    const fetchImpl = makeServerFetch(server, new Set([UUID]));
    // Override to track calls.
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        calls.push(method);
        return makeServerFetch(server, new Set([UUID]))(url, init);
      },
    );

    const cache = new IDBEditorWorkspaceAdapter();
    const remote = new HttpEditorWorkspaceAdapter(fetchImpl);
    const { logger } = warnCollector();
    let tenant = false;
    const adapter = new CachedEditorWorkspaceAdapter(
      cache,
      remote,
      () => (tenant ? "org-1" : null),
      () => Promise.resolve("user-1"),
      logger,
    );

    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 1,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID);
    await adapter.saveWorkspace(UUID, makeWorkspace(2000)); // timer armed (personal)

    // Switch to org tenant.
    tenant = true;

    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    const puts = calls.filter((c) => c === "PUT");
    assert.equal(puts.length, 0, "no PUT after org switch");
  });

  it("a save conflict pauses until the next load, and the next load un-pauses", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });

    await adapter.loadWorkspace(UUID);

    // Server returns 409 on save.
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "GET") {
          const doc = server.get(id);
          if (!doc) return new Response(null, { status: 404 });
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: doc.projectId,
              payload: doc.payload,
              updatedAt: doc.updatedAt,
            }),
            { status: 200, headers: { ETag: `"rev:${doc.rev}"` } },
          );
        }
        if (method === "PUT")
          return new Response("conflict", {
            status: 409,
            headers: { ETag: '"rev:9"' },
          });
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCallsOf(fetchImpl).length, 1, "one PUT before 409");

    // After 409: paused. Another save sends nothing.
    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCallsOf(fetchImpl).length, 1, "no PUT while paused");

    // Reset fetch to normal (server at rev 9 now).
    server.set(UUID, {
      payload: makeWorkspace(3000),
      rev: 9,
      updatedAt: 3000,
      projectId: UUID,
    });
    fetchImpl.mockImplementation(makeServerFetch(server, new Set([UUID])));

    // Next load: dirty (3000 != 1000) + not moved? Server rev 9 != stamp rev 5 → moved → CONFLICT.
    // Hmm, need server rev == stamp rev for catchUp.
    // Set server rev to match stamp rev (5).
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID);
    // The load clears pausedIds, sees dirty (3000 != 1000) + not moved (5 == 5) → catchUp.
    // But we don't want to actually PUT here — just verify the pause is cleared.
    assert.equal(adapter["pausedIds"].has(UUID), false, "un-paused after load");
  });
});

describe("CachedEditorWorkspaceAdapter Item 7/8: cache staleness", () => {
  it("a failed cache read with a server copy returns the failure and writes nothing", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    server.set(UUID, { payload: ws, rev: 3, updatedAt: 1000, projectId: UUID });

    // Make cache.loadWorkspace fail.
    const loadSpy = vi.spyOn(cache, "loadWorkspace").mockResolvedValueOnce({
      success: false,
      error: { kind: "Unknown", message: "IDB error" } as never,
    });

    const result = await adapter.loadWorkspace(UUID);
    assert.equal(result.success, false);
    assert.equal(result.error?.kind, "Unknown");

    // Cache was not written to (saveWorkspace not called on cache).
    const putCalls = putCallsOf(fetchImpl);
    assert.equal(putCalls.length, 0, "no PUT when cache read fails");
  });

  it("i a save that lands while the load's GET is pending keeps the saved content (no cache entry at load start)", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const wsA = makeWorkspace(1000);
    server.set(UUID, {
      payload: wsA,
      rev: 1,
      updatedAt: 1000,
      projectId: UUID,
    });
    let getInFlight = false;
    let resolveGet!: (v: Response) => void;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET") {
          return new Promise((resolve) => {
            getInFlight = true;
            resolveGet = resolve as (v: Response) => void;
          }) as unknown as Response;
        }
        if (method === "PUT")
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id: UUID,
              projectId: UUID,
              payload: {},
              updatedAt: 2000,
            }),
            { status: 200, headers: { ETag: '"rev:2"' } },
          );
        return new Response("nope", { status: 500 });
      },
    );

    // (i) nothing in the cache when the load starts.
    const loadPromise = adapter.loadWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(getInFlight, true, "GET is in flight when the save lands");

    // A save lands while the GET is pending.
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));

    // Resolve the GET with a DIFFERENT payload (wsA) and rev (1).
    resolveGet(
      new Response(
        JSON.stringify({
          kind: "workspace",
          id: UUID,
          projectId: UUID,
          payload: wsA,
          updatedAt: 1000,
        }),
        { status: 200, headers: { ETag: '"rev:1"' } },
      ),
    );
    const result = await loadPromise;

    const after = await cache.loadWorkspace(UUID);
    assert.ok(after.success && after.value);
    assert.equal(
      after.value!.updatedAt,
      2000,
      "cache holds the SAVED content, not the server's",
    );
    assert.ok(result.success && result.value);
    assert.equal(
      result.value!.updatedAt,
      2000,
      "load returns the saved content",
    );
  });

  it("ii a save that lands while the load's GET is pending keeps the saved content (clean confirmed entry, stamp rev below server's)", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const wsA = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, wsA);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    // Server moved: same payload, higher rev.
    server.set(UUID, {
      payload: wsA,
      rev: 9,
      updatedAt: 1000,
      projectId: UUID,
    });
    let getInFlight = false;
    let resolveGet!: (v: Response) => void;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET") {
          return new Promise((resolve) => {
            getInFlight = true;
            resolveGet = resolve as (v: Response) => void;
          }) as unknown as Response;
        }
        if (method === "PUT")
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id: UUID,
              projectId: UUID,
              payload: {},
              updatedAt: 2000,
            }),
            { status: 200, headers: { ETag: '"rev:2"' } },
          );
        return new Response("nope", { status: 500 });
      },
    );

    const loadPromise = adapter.loadWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(getInFlight, true, "GET is in flight when the save lands");

    // A save lands while the GET is pending.
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));

    // Resolve the GET: server says rev 9, payload wsA.
    resolveGet(
      new Response(
        JSON.stringify({
          kind: "workspace",
          id: UUID,
          projectId: UUID,
          payload: wsA,
          updatedAt: 1000,
        }),
        { status: 200, headers: { ETag: '"rev:9"' } },
      ),
    );
    const result = await loadPromise;

    const after = await cache.loadWorkspace(UUID);
    assert.ok(after.success && after.value);
    assert.equal(
      after.value!.updatedAt,
      2000,
      "cache holds the SAVED content, not the server's",
    );
    assert.ok(result.success && result.value);
    assert.equal(
      result.value!.updatedAt,
      2000,
      "load returns the saved content",
    );
  });
});

describe("CachedEditorWorkspaceAdapter Item 1: no self-conflict", () => {
  it("two saves do not self-conflict: the second carries the rev the first returned", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    server.set(UUID, { payload: ws, rev: 1, updatedAt: 1000, projectId: UUID });

    await adapter.loadWorkspace(UUID);

    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 2, "two PUTs");
    const h2 = new Headers(puts[1]![1]!.headers);
    assert.equal(
      h2.get("If-Match"),
      '"rev:2"',
      "second PUT carries rev from first",
    );
    assert.equal(warns.length, 0, "no warnings");
    const rec = await cache.getConflicts();
    assert.equal(rec?.count ?? 0, 0, "zero conflict records");
  });

  it("first is createOnly, second carries the returned rev", async () => {
    const { adapter, cache, fetchImpl, warns } = makeAdapters();
    await adapter.loadWorkspace(UUID); // GET 404 → firstWriteAfter404

    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 2, "two PUTs");
    const h1 = new Headers(puts[0]![1]!.headers);
    assert.equal(h1.get("If-None-Match"), "*", "first PUT is createOnly");
    const h2 = new Headers(puts[1]![1]!.headers);
    assert.equal(h2.get("If-Match"), '"rev:1"', "second PUT carries rev");
    assert.equal(warns.length, 0, "no warnings");
    const rec = await cache.getConflicts();
    assert.equal(rec?.count ?? 0, 0, "zero conflict records");
  });

  it("a successful first save sends If-None-Match: * and stores the returned revision in the stamp", async () => {
    const { adapter, cache, fetchImpl } = makeAdapters();
    // Server has no document (404) and there is no cache/stamp.
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET") return new Response(null, { status: 404 });
        if (method === "PUT") {
          return new Response(null, {
            status: 201,
            headers: { ETag: '"rev:7"' },
          });
        }
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.loadWorkspace(UUID); // GET 404 → firstWriteAfter404

    await adapter.saveWorkspace(UUID, makeWorkspace(1000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 1, "one PUT");
    const headers = new Headers(puts[0]![1]!.headers);
    assert.equal(headers.get("If-None-Match"), "*", "createOnly first save");
    assert.equal(headers.get("If-Match"), null, "no If-Match on first save");

    // stamp.rev equals the revision in the PUT response's ETag, whatever
    // number that is.
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp stored after first save");
    assert.equal(stamp!.rev, 7, "stamp rev from response ETag");
  });

  it("a second save while the first createOnly PUT is in flight follows it with If-Match and nothing is paused", async () => {
    const { adapter, cache, fetchImpl, warns } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    // Simulate a prior 404 load: firstWriteAfter404 set, no stamp.
    adapter["firstWriteAfter404"].add(UUID);

    let resolvePut!: (v: Response) => void;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET") return new Response(null, { status: 404 });
        if (method === "PUT") {
          return new Promise((resolve) => {
            resolvePut = (r) => resolve(r);
          });
        }
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.ok(resolvePut, "PUT in flight");

    await adapter.saveWorkspace(UUID, makeWorkspace(3000));

    resolvePut(
      new Response(
        JSON.stringify({
          kind: "workspace",
          id: UUID,
          projectId: UUID,
          payload: {},
          updatedAt: 2000,
        }),
        { status: 200, headers: { ETag: '"rev:1"' } },
      ),
    );
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 2, "two PUTs");
    const h2 = new Headers(puts[1]![1]!.headers);
    assert.equal(
      h2.get("If-Match"),
      '"rev:1"',
      "second PUT carries rev from first",
    );
    assert.equal(warns.length, 0, "no warnings");
    const rec = await cache.getConflicts();
    assert.equal(rec?.count ?? 0, 0, "zero conflict records");
  });

  it("a second save while the first stamped PUT is in flight follows it with the new revision", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });

    await adapter.loadWorkspace(UUID);

    let resolvePut!: (v: Response) => void;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "GET") {
          const doc = server.get(id);
          if (!doc) return new Response(null, { status: 404 });
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: doc.projectId,
              payload: doc.payload,
              updatedAt: doc.updatedAt,
            }),
            { status: 200, headers: { ETag: `"rev:${doc.rev}"` } },
          );
        }
        if (method === "PUT") {
          return new Promise((resolve) => {
            resolvePut = (r) => {
              const doc = server.get(id);
              if (doc) {
                doc.rev = 6;
                doc.updatedAt = Date.now();
              }
              resolve(r);
            };
          });
        }
        if (method === "DELETE") {
          server.delete(id);
          return new Response(null, { status: 204 });
        }
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.ok(resolvePut, "PUT in flight");

    await adapter.saveWorkspace(UUID, makeWorkspace(3000));

    resolvePut(
      new Response(
        JSON.stringify({
          kind: "workspace",
          id: UUID,
          projectId: UUID,
          payload: {},
          updatedAt: 2000,
        }),
        { status: 200, headers: { ETag: '"rev:6"' } },
      ),
    );
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 2, "two PUTs");
    const h2 = new Headers(puts[1]![1]!.headers);
    assert.equal(h2.get("If-Match"), '"rev:6"', "second PUT carries new rev");
    assert.equal(warns.length, 0, "no warnings");
    const rec = await cache.getConflicts();
    assert.equal(rec?.count ?? 0, 0, "zero conflict records");
  });

  it("a chained second write re-reads the stamp so PUT 2 carries the new rev, not a stale If-Match", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 1, updatedAt: 1000, projectId: UUID });
    await adapter.loadWorkspace(UUID);

    let resolvePut!: (v: Response) => void;
    fetchImpl.mockImplementationOnce(async (url: string | URL | Request) => {
      return new Promise((resolve) => {
        resolvePut = (r) => {
          const id = /\/workspace\/(.+)/.exec(String(url))![1]!;
          const doc = server.get(id);
          if (doc) {
            doc.rev = 2;
            doc.updatedAt = Date.now();
          }
          resolve(r);
        };
      });
    });

    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    vi.advanceTimersByTime(REMOTE_DEBOUNCE_MS);
    await vi.advanceTimersByTimeAsync(0);
    assert.ok(resolvePut, "PUT #1 in flight");

    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    vi.advanceTimersByTime(REMOTE_DEBOUNCE_MS);
    await vi.advanceTimersByTimeAsync(0);

    resolvePut(
      new Response(
        JSON.stringify({
          kind: "workspace",
          id: UUID,
          projectId: UUID,
          payload: {},
          updatedAt: 2000,
        }),
        { status: 200, headers: { ETag: '"rev:2"' } },
      ),
    );
    await vi.advanceTimersByTimeAsync(0);

    const put2Headers = new Headers(putCallsOf(fetchImpl)[1]![1]!.headers);
    assert.equal(
      put2Headers.get("If-Match"),
      '"rev:2"',
      "second PUT carries the new rev",
    );
    assert.equal(warns.length, 0, "no warnings");
    const rec = await cache.getConflicts();
    assert.equal(rec?.count ?? 0, 0, "zero conflict records");
    assert.equal(adapter["pausedIds"].has(UUID), false, "id not paused");

    await adapter.saveWorkspace(UUID, makeWorkspace(4000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCallsOf(fetchImpl).length, 3, "third save sends a PUT");
  });
});

describe("CachedEditorWorkspaceAdapter Item 11: first write", () => {
  it("a failed lift does not leave the next save unconditional", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));

    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET") return new Response(null, { status: 404 });
        if (method === "PUT")
          return new Response("server error", { status: 500 });
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.loadWorkspace(UUID); // lift PUT fails
    assert.ok(warns.some((w) => /lift PUT failed/.test(w)));
    assert.equal(await cache.getLiftStamp(UUID), null);

    // Another device creates the document.
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 1,
      updatedAt: 1000,
      projectId: UUID,
    });

    const beforePuts = putCallsOf(fetchImpl).length;
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    const afterPuts = putCallsOf(fetchImpl).length;
    assert.equal(
      afterPuts - beforePuts,
      0,
      "no PUT after failed lift when cache has entry",
    );
  });

  it("a first save finds a copy created elsewhere and does not overwrite it", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();

    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "GET") {
          const doc = server.get(id);
          if (!doc) return new Response(null, { status: 404 });
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: doc.projectId,
              payload: doc.payload,
              updatedAt: doc.updatedAt,
            }),
            { status: 200, headers: { ETag: `"rev:${doc.rev}"` } },
          );
        }
        if (method === "PUT") {
          const headers = new Headers(init?.headers);
          if (headers.get("If-None-Match") === "*") {
            const doc = server.get(id);
            if (doc) {
              return new Response("exists", {
                status: 412,
                headers: { ETag: `"rev:${doc.rev}"` },
              });
            }
            const body = JSON.parse(init?.body as string);
            server.set(id, {
              payload: body.payload,
              rev: 1,
              updatedAt: Date.now(),
              projectId: body.projectId ?? null,
            });
            const d = server.get(id)!;
            return new Response(
              JSON.stringify({
                kind: "workspace",
                id,
                projectId: d.projectId,
                payload: d.payload,
                updatedAt: d.updatedAt,
              }),
              { status: 200, headers: { ETag: `"rev:${d.rev}"` } },
            );
          }
          return new Response("nope", { status: 500 });
        }
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.loadWorkspace(UUID); // GET 404 → firstWriteAfter404 set, cache empty
    assert.equal(await cache.getLiftStamp(UUID), null);

    // Another device creates the document.
    server.set(UUID, {
      payload: makeWorkspace(999),
      rev: 1,
      updatedAt: 999,
      projectId: UUID,
    });

    // Save → timer fires → createOnly PUT → 412 (exists) → "created elsewhere", no overwrite.
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.ok(
      warns.some((w) => /created elsewhere before the first save/.test(w)),
    );
    // Item 10(c): conflict record + browser copy preserved + id paused.
    const rec = await cache.getConflicts();
    assert.ok(rec && rec.count === 1);
    assert.equal(rec!.last[0]!.where, "first-save");
    assert.equal(rec!.last[0]!.stampRev, null);
    assert.equal(rec!.last[0]!.serverRev, 1, "first-save server rev");

    assert.equal(
      putCallsOf(fetchImpl).length,
      1,
      "one PUT (the createOnly that got 412)",
    );
    // Browser copy byte-identical (save wrote to cache, but server unchanged).
    const after = await cache.loadWorkspace(UUID);
    assert.ok(after.success && after.value);
    assert.deepEqual(
      after.value,
      makeWorkspace(2000),
      "browser copy unchanged",
    );
    // Server keeps the other device's value.
    assert.equal(server.get(UUID)!.rev, 1);

    // A following save sends nothing (paused).
    const beforePuts = putCallsOf(fetchImpl).length;
    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(
      putCallsOf(fetchImpl).length,
      beforePuts,
      "no PUT while paused",
    );
  });
});

describe("CachedEditorWorkspaceAdapter Item 14: clearWorkspace", () => {
  it("clear does not delete a server copy whose rev moved", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    // Server moved to rev 9.
    server.set(UUID, {
      payload: makeWorkspace(2000),
      rev: 9,
      updatedAt: 2000,
      projectId: UUID,
    });

    await adapter.clearWorkspace(UUID);

    const methods = allMethodsOf(fetchImpl);
    assert.deepEqual(methods, ["DELETE"], "one conditional DELETE");
    assert.ok(
      warns.some((w) =>
        /server copy changed on another device, not deleted/.test(w),
      ),
    );
    // Item 10(b): conflict record for the discard's 412.
    const rec = await cache.getConflicts();
    assert.ok(rec && rec.count === 1);
    assert.equal(rec!.last[0]!.where, "discard");
    assert.equal(rec!.last[0]!.stampRev, 5);
    assert.equal(rec!.last[0]!.serverRev, 9, "discard server rev");
    assert.equal(server.has(UUID), true, "server copy preserved");
    assert.equal(await cache.getLiftStamp(UUID), null, "stamp removed");
    const cacheAfter = await cache.loadWorkspace(UUID);
    // A discard is this device's decision about this device's copy: it is
    // cleared. What survives is the other device's work, on the server.
    assert.equal(cacheAfter.success && cacheAfter.value, null, "cache cleared");
  });

  it("clear cancels a pending save timer so no PUT fires", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 1,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID);
    await adapter.saveWorkspace(UUID, makeWorkspace(2000)); // timer armed

    await adapter.clearWorkspace(UUID); // epoch increment, timer cancelled
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.equal(
      putCallsOf(fetchImpl).length,
      0,
      "no PUT after clear cancels timer",
    );
    assert.equal(
      server.has(UUID),
      false,
      "server copy deleted by clear's own DELETE",
    );
  });

  it("a clearWorkspace during a save's slow stamp read DELETEs with the new rev", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });
    await adapter.loadWorkspace(UUID);

    let resolvePut!: (v: Response) => void;
    let resolveGetDelay!: () => void;
    fetchImpl.mockImplementationOnce(async (url: string | URL | Request) => {
      return new Promise((resolve) => {
        resolvePut = (r) => {
          idb.getDelay = () =>
            new Promise<void>((resolve) => {
              resolveGetDelay = resolve;
            });
          const id = /\/workspace\/(.+)/.exec(String(url))![1]!;
          const doc = server.get(id);
          if (doc) {
            doc.rev = 6;
            doc.updatedAt = Date.now();
          }
          resolve(r);
        };
      });
    });

    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    vi.advanceTimersByTime(REMOTE_DEBOUNCE_MS);
    await vi.advanceTimersByTimeAsync(0);
    assert.ok(resolvePut, "PUT in flight");

    resolvePut(
      new Response(
        JSON.stringify({
          kind: "workspace",
          id: UUID,
          projectId: UUID,
          payload: {},
          updatedAt: 2000,
        }),
        { status: 200, headers: { ETag: '"rev:6"' } },
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    assert.ok(resolveGetDelay, "post-PUT stamp read blocked on getDelay");

    const clearPromise = adapter.clearWorkspace(UUID);

    resolveGetDelay();
    idb.getDelay = null;

    await clearPromise;

    const deleteCalls = fetchImpl.mock.calls.filter(
      (c) => (c[1]?.method ?? "GET").toUpperCase() === "DELETE",
    );
    assert.equal(deleteCalls.length, 1, "one DELETE");
    const delHeaders = new Headers(deleteCalls[0]![1]!.headers);
    assert.equal(
      delHeaders.get("If-Match"),
      '"rev:6"',
      "DELETE If-Match is the new rev",
    );
    assert.equal(server.has(UUID), false, "server copy deleted");
    assert.equal(
      await cache.getLiftStamp(UUID),
      null,
      "no stamp or marker remains",
    );
    const loadResult = await adapter.loadWorkspace(UUID);
    assert.equal(
      loadResult.success && loadResult.value,
      null,
      "load returns null (discarded content not revived)",
    );
  });

  it("a save scheduled while clearWorkspace waits for the cache clear is cancelled", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 1, updatedAt: 1000, projectId: UUID });
    await adapter.loadWorkspace(UUID);

    // Make cache.clearWorkspace slow so a save can be interleaved during the
    // clear, racing ahead of the DELETE.
    let resolveClear!: () => void;
    vi.spyOn(cache, "clearWorkspace").mockImplementationOnce(async (sid) => {
      await new Promise<void>((resolve) => {
        resolveClear = resolve;
      });
      return cache.clearWorkspace(sid);
    });

    // Start clearWorkspace — it stalls on the slow cache clear.
    const clearPromise = adapter.clearWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);

    // While the cache clear is stuck, schedule a save (arms a timer).
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(0);

    // Let the cache clear finish — the fix's cancelWriteTimer runs after
    // the clear and should cancel the timer armed above.
    resolveClear();
    await clearPromise;

    // Let any pending timer fire.
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.equal(
      putCallsOf(fetchImpl).length,
      0,
      "no PUT sent after the DELETE",
    );
    assert.equal(server.has(UUID), false, "server holds no copy");
  });

  it("a save made while a discard waits for a write does not survive the discard", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });
    await adapter.loadWorkspace(UUID);

    // Fake fetch: the FIRST PUT is held open by a resolver the test releases
    // later; all other verbs go through the real server mock, which refuses a
    // PUT or DELETE whose If-Match is not the current rev.
    const serverFetch = fetchImpl.getMockImplementation()!;
    let putCount = 0;
    const resolvers: Array<(v: Response) => void> = [];
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "PUT") {
          putCount++;
          if (putCount === 1) {
            return new Promise<Response>((res) => {
              resolvers[0] = (resp) => res(resp);
            });
          }
        }
        return serverFetch(url, init) as unknown as Response;
      },
    );

    // Save #1: timer armed, write #1 in flight (held open).
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCount, 1, "first PUT is in flight");

    const putsBeforeDiscard = putCallsOf(fetchImpl).length;

    // Discard starts and awaits the in-flight write.
    const clearPromise = adapter.clearWorkspace(UUID);

    // While the discard waits, the editor saves again (arms a timer).
    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    // Release the held-open write so it fails (500): no compensating DELETE.
    resolvers[0](new Response("server error", { status: 500 }));
    await vi.advanceTimersByTimeAsync(0);

    // Let everything settle and any remaining timers run.
    await clearPromise;
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.equal(
      putCallsOf(fetchImpl).length,
      putsBeforeDiscard,
      "no PUT sent after clearWorkspace was called",
    );
    assert.equal(server.has(UUID), false, "server holds no copy");

    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(
      stamp === null || stamp.discarded === true,
      "no non-discarded stamp remains",
    );

    const loadResult = await adapter.loadWorkspace(UUID);
    assert.equal(
      loadResult.success && loadResult.value,
      null,
      "load returns null (discarded content not revived)",
    );
  });

  it("a save that began before a discard arms no timer while the discard is in flight", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });
    await adapter.loadWorkspace(UUID);

    // Hold the save's stamp read open so a discard can begin underneath it.
    const realStamp: LiftStamp = {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    };
    let resolveSaveStamp!: () => void;
    vi.spyOn(cache, "getLiftStamp").mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        resolveSaveStamp = resolve;
      });
      return realStamp;
    });

    // Start the save WITHOUT awaiting it; it parks in its stamp read.
    const savePromise = adapter.saveWorkspace(UUID, makeWorkspace(2000));
    // Let it reach its stamp read first so this once-mock is consumed by the
    // save, not by the discard's own stamp read.
    await vi.advanceTimersByTimeAsync(0);

    // Hold the discard's cache clear open so the discard stalls mid-flight,
    // leaving the discarding marker set while the save is still parked.
    let resolveClear!: () => void;
    vi.spyOn(cache, "clearWorkspace").mockImplementationOnce(async (sid) => {
      await new Promise<void>((resolve) => {
        resolveClear = resolve;
      });
      return cache.clearWorkspace(sid);
    });

    // Start the discard WITHOUT awaiting it; it stalls on the slow cache clear.
    const clearPromise = adapter.clearWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);

    const putsBeforeDiscard = putCallsOf(fetchImpl).length;

    // Release the save's stamp read and let it settle. With the guard in place
    // it returns at the second discarding.has check; without it, it arms a
    // timer that the discard's cancelWriteTimer should still cancel.
    resolveSaveStamp();
    await savePromise;

    // Only now release the discard and let it drain (cache clear, DELETE,
    // finally).
    resolveClear();
    await clearPromise;

    // Let any armed timer fire — twice, to be sure nothing sneaks through.
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.equal(
      putCallsOf(fetchImpl).length,
      putsBeforeDiscard,
      "no PUT sent after clearWorkspace was called",
    );
    assert.equal(server.has(UUID), false, "server holds no copy");

    const loadResult = await adapter.loadWorkspace(UUID);
    assert.equal(
      loadResult.success && loadResult.value,
      null,
      "load returns null (discarded content not revived)",
    );
  });

  it("a save made during a discard writes nothing to the browser cache", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });
    await adapter.loadWorkspace(UUID);

    // Hold the discard open on its cache clear so discarding stays set while a
    // save re-enters saveWorkspace during the discard window.
    let resolveClear!: () => void;
    vi.spyOn(cache, "clearWorkspace").mockImplementationOnce(async (sid) => {
      await new Promise<void>((resolve) => {
        resolveClear = resolve;
      });
      return cache.clearWorkspace(sid);
    });

    const saveSpy = vi.spyOn(cache, "saveWorkspace");

    const clearPromise = adapter.clearWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);

    // While the discard is in flight, the editor saves.
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(0);

    assert.equal(
      saveSpy.mock.calls.length,
      0,
      "a save made during a discard writes nothing to the browser cache",
    );

    // Let the discard finish.
    resolveClear();
    await clearPromise;
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    const cachedAfter = await cache.loadWorkspace(UUID);
    assert.equal(
      cachedAfter.success && cachedAfter.value,
      null,
      "browser cache holds no workspace after the discard",
    );
    const putsBefore = putCallsOf(fetchImpl).length;
    const loadResult = await adapter.loadWorkspace(UUID);
    assert.equal(
      putCallsOf(fetchImpl).length - putsBefore,
      0,
      "loadWorkspace after the discard sends no PUT",
    );
    assert.equal(
      loadResult.success && loadResult.value,
      null,
      "loadWorkspace after the discard returns null",
    );
  });

  it("a save during a tenant discard's slow cache clear is refused until the clear finishes", async () => {
    const { adapter, cache, fetchImpl } = makeAdapters({
      tenantId: "tenant-1",
    });
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    await adapter.loadWorkspace(UUID);

    // Hold the tenant-path cache clear open. Today (no `await` on the return)
    // the finally deletes the id from `discarding` before the clear resolves,
    // so the discard window closes while the cache clear is still pending.
    let resolveClear!: () => void;
    vi.spyOn(cache, "clearWorkspace").mockImplementationOnce(async (sid) => {
      await new Promise<void>((resolve) => {
        resolveClear = resolve;
      });
      return cache.clearWorkspace(sid);
    });

    const clearPromise = adapter.clearWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);

    // While the cache clear is still pending, the editor saves.
    const saveSpy = vi.spyOn(cache, "saveWorkspace");
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(0);

    assert.equal(
      saveSpy.mock.calls.length,
      0,
      "a save during a discard's cache clear writes nothing to the browser cache",
    );

    // Let the discard finish.
    resolveClear();
    await clearPromise;
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    const cachedAfter = await cache.loadWorkspace(UUID);
    assert.equal(
      cachedAfter.success && cachedAfter.value,
      null,
      "browser cache holds nothing after the discard",
    );
    assert.equal(
      putCallsOf(fetchImpl).length,
      0,
      "no PUT sent for a tenant discard",
    );
  });

  it("a save whose stamp is gone before the timer fires sends no PUT", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(2000);
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 2000, projectId: UUID });
    await adapter.loadWorkspace(UUID);
    assert.equal((await cache.getLiftStamp(UUID))?.rev, 5);

    // Schedule a save — the timer captures If-Match 5.
    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    // Drop the stamp before the timer fires.
    await cache.setLiftStamp(UUID, null);

    const putsBefore = putCallsOf(fetchImpl).length;
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.equal(
      putCallsOf(fetchImpl).length - putsBefore,
      0,
      "no PUT sent when the captured stamp is gone before the timer fired",
    );
  });

  it("a save whose stamp became a discard marker before the timer fires sends no PUT", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(2000);
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 2000, projectId: UUID });
    await adapter.loadWorkspace(UUID);

    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    // Replace the stamp by this user's discard marker before the timer fires.
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 0,
      confirmed: false,
      discarded: true,
    });

    const putsBefore = putCallsOf(fetchImpl).length;
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.equal(
      putCallsOf(fetchImpl).length - putsBefore,
      0,
      "no PUT sent when the captured stamp became a discard marker",
    );
  });

  it("an overlapping discard keeps the workspace closed to saves until the last one ends", async () => {
    const { adapter, cache, fetchImpl } = makeAdapters({
      tenantId: "tenant-1",
    });
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    await adapter.loadWorkspace(UUID);

    // Hold every clearWorkspace on its own resolver. The mock resolves without
    // clearing the cache — this test targets the discarding counter only.
    const resolvers: Array<() => void> = [];
    vi.spyOn(cache, "clearWorkspace").mockImplementation(
      async (_sid: string) => {
        const i = resolvers.length;
        await new Promise<void>((resolve) => {
          resolvers[i] = () => resolve();
        });
        return { success: true, value: undefined };
      },
    );

    const saveSpy = vi.spyOn(cache, "saveWorkspace");

    // Two overlapping clearWorkspace calls for the same id.
    const clearP1 = adapter.clearWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);
    const clearP2 = adapter.clearWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);

    // The first ends while the second still waits.
    resolvers[0]();
    await clearP1;
    await vi.advanceTimersByTimeAsync(0);

    // A save during this window must still be refused: cache untouched.
    saveSpy.mockClear();
    const putsBefore = putCallsOf(fetchImpl).length;
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.equal(
      saveSpy.mock.calls.length,
      0,
      "save during overlapping discard writes nothing to the browser cache",
    );
    assert.equal(
      putCallsOf(fetchImpl).length - putsBefore,
      0,
      "no PUT from a save during an overlapping discard",
    );

    resolvers[1]();
    await clearP2;
  });

  it("a discard landing during the stamp read before a write sends no PUT", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });
    await adapter.loadWorkspace(UUID);

    // Arm save #1's timer first (so saveWorkspace's own stamp read uses the
    // real cache), then hold open the post-PUT stamp read in _doRemoteWrite.
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    let resolveStamp!: () => void;
    vi.spyOn(cache, "getLiftStamp").mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        resolveStamp = resolve;
      });
      return {
        ownerId: "user-1",
        rev: 5,
        syncedUpdatedAt: 1000,
        confirmed: true,
      };
    });

    // Fire the timer; _doRemoteWrite blocks at the stamp read.
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCallsOf(fetchImpl).length, 0, "PUT not sent yet");

    // Discard lands while the stamp read is suspended; its epoch bumps.
    const clearPromise = adapter.clearWorkspace(UUID);
    resolveStamp();
    await vi.advanceTimersByTimeAsync(0);
    await clearPromise;
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.equal(
      putCallsOf(fetchImpl).length,
      0,
      "no PUT sent when a discard lands during the stamp read",
    );
  });
});

describe("CachedEditorWorkspaceAdapter Item 4: discard marker", () => {
  it("a discard while offline does not come back at the next load, and the server copy is deleted then", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });

    // Override: DELETE fails (offline), GET still works.
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "GET") {
          const doc = server.get(id);
          if (!doc) return new Response(null, { status: 404 });
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: doc.projectId,
              payload: doc.payload,
              updatedAt: doc.updatedAt,
            }),
            { status: 200, headers: { ETag: `"rev:${doc.rev}"` } },
          );
        }
        if (method === "DELETE")
          return new Response("network error", { status: 500 });
        if (method === "PUT") return new Response("nope", { status: 500 });
        return new Response("nope", { status: 500 });
      },
    );

    // clearWorkspace: conditional DELETE fails (500) → marker written.
    await adapter.clearWorkspace(UUID);
    assert.equal(
      server.has(UUID),
      true,
      "server copy still there (DELETE failed)",
    );

    const mark = await cache.getLiftStamp(UUID);
    assert.ok(mark && mark.discarded, "discard marker written");

    // Next load: GET 200, rev matches marker → retry DELETE → success.
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "GET") {
          const doc = server.get(id);
          if (!doc) return new Response(null, { status: 404 });
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: doc.projectId,
              payload: doc.payload,
              updatedAt: doc.updatedAt,
            }),
            { status: 200, headers: { ETag: `"rev:${doc.rev}"` } },
          );
        }
        if (method === "DELETE") {
          server.delete(id);
          return new Response(null, { status: 204 });
        }
        return new Response("nope", { status: 500 });
      },
    );

    const result = await adapter.loadWorkspace(UUID);
    assert.equal(
      result.success && result.value,
      null,
      "load returns null (discarded)",
    );
    assert.equal(server.has(UUID), false, "server copy deleted on retry");
    assert.equal(await cache.getLiftStamp(UUID), null, "marker dropped");
  });

  it("a discard that got 429 does not come back until the DELETE succeeds", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 3,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 3, updatedAt: 1000, projectId: UUID });

    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "GET") {
          const doc = server.get(id);
          if (!doc) return new Response(null, { status: 404 });
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: doc.projectId,
              payload: doc.payload,
              updatedAt: doc.updatedAt,
            }),
            { status: 200, headers: { ETag: `"rev:${doc.rev}"` } },
          );
        }
        if (method === "DELETE")
          return new Response("rate limited", { status: 429 });
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.clearWorkspace(UUID);
    const mark = await cache.getLiftStamp(UUID);
    assert.ok(mark && mark.discarded, "marker written on 429");

    // Retry load: 429 → keep marker, return null.
    const result = await adapter.loadWorkspace(UUID);
    assert.equal(
      result.success && result.value,
      null,
      "load returns null (marker kept)",
    );
    assert.ok(await cache.getLiftStamp(UUID), "marker still present");
  });

  it("a discard marker and a server copy that moved: the moved copy is loaded and the marker is gone", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });

    // clearWorkspace: DELETE returns 500 → marker on rev 5.
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "GET") {
          const doc = server.get(id);
          if (!doc) return new Response(null, { status: 404 });
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: doc.projectId,
              payload: doc.payload,
              updatedAt: doc.updatedAt,
            }),
            { status: 200, headers: { ETag: `"rev:${doc.rev}"` } },
          );
        }
        if (method === "DELETE") return new Response("error", { status: 500 });
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.clearWorkspace(UUID);
    const mark = await cache.getLiftStamp(UUID);
    assert.ok(mark && mark.discarded, "marker written");

    // Server moved: another device wrote rev 9.
    server.set(UUID, {
      payload: makeWorkspace(2000),
      rev: 9,
      updatedAt: 2000,
      projectId: UUID,
    });

    const result = await adapter.loadWorkspace(UUID);
    assert.ok(result.success && result.value);
    assert.equal(result.value!.updatedAt, 2000, "moved server copy returned");
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp && !stamp.discarded, "marker dropped, new stamp present");
  });

  it("a discard marker survives a failed GET and still returns nothing", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });

    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "DELETE") return new Response("error", { status: 500 });
        if (method === "GET")
          return new Response("network error", { status: 500 });
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.clearWorkspace(UUID);
    const mark = await cache.getLiftStamp(UUID);
    assert.ok(mark && mark.discarded, "marker written");

    // Load: GET fails → keep marker, return null.
    const result = await adapter.loadWorkspace(UUID);
    assert.equal(
      result.success && result.value,
      null,
      "load returns null on failed GET",
    );
    assert.ok(
      await cache.getLiftStamp(UUID),
      "marker still present after failed GET",
    );
  });

  it("clear with a foreign stamp makes no request", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    await cache.setLiftStamp(UUID, {
      ownerId: "other-user",
      rev: 9,
      syncedUpdatedAt: 500,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 9,
      updatedAt: 500,
      projectId: UUID,
    });

    await adapter.clearWorkspace(UUID);

    assert.equal(
      fetchImpl.mock.calls.length,
      0,
      "no request with foreign stamp",
    );
    assert.equal(
      (await cache.getLiftStamp(UUID))?.ownerId,
      "other-user",
      "foreign copy and stamp kept",
    );
  });

  it("clear cancels a pending save timer so no PUT fires", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 1,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID);
    await adapter.saveWorkspace(UUID, makeWorkspace(2000)); // timer armed

    await adapter.clearWorkspace(UUID); // epoch increment, timer cancelled
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.equal(
      putCallsOf(fetchImpl).length,
      0,
      "no PUT after clear cancels timer",
    );
    assert.equal(
      server.has(UUID),
      false,
      "server copy deleted by clear's own DELETE",
    );
    assert.equal(await cache.getLiftStamp(UUID), null, "stamp removed");
    const cacheAfter = await cache.loadWorkspace(UUID);
    assert.equal(cacheAfter.success && cacheAfter.value, null, "cache cleared");
  });
});

describe("CachedEditorWorkspaceAdapter Item 1: save after a failed discard", () => {
  it("T1 a save after a failed discard keeps the marker and sends nothing", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });

    // Discard whose DELETE fails → marker written on rev 5.
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "DELETE")
          return new Response("network error", { status: 500 });
        return new Response("nope", { status: 500 });
      },
    );
    await adapter.clearWorkspace(UUID);
    const mark = await cache.getLiftStamp(UUID);
    assert.ok(mark && mark.discarded, "discard marker written");
    const callsAfterClear = fetchImpl.mock.calls.length;

    // Save new content; no load between the discard and the save.
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));

    // Advance the save timer — nothing should be sent.
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.equal(
      fetchImpl.mock.calls.length,
      callsAfterClear,
      "save after a failed discard sends no request",
    );
    const markAfter = await cache.getLiftStamp(UUID);
    assert.ok(markAfter && markAfter.discarded, "marker is still there");
    const cached = await cache.loadWorkspace(UUID);
    assert.ok(cached.success && cached.value, "cache has the new content");
    assert.equal(cached.value!.updatedAt, 2000);
  });

  it("T2 load resolves a kept marker by deleting the server copy and lifting the new cache entry create-only", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });
    const serverFetch = fetchImpl.getMockImplementation()!;

    // Discard whose DELETE fails → marker on rev 5.
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "DELETE")
          return new Response("network error", { status: 500 });
        return new Response("nope", { status: 500 });
      },
    );
    await adapter.clearWorkspace(UUID);
    const mark = await cache.getLiftStamp(UUID);
    assert.ok(mark && mark.discarded, "discard marker written");

    // Save new content; no load between the discard and the save.
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    const callsBeforeLoad = fetchImpl.mock.calls.length;

    // Load: server still at the marker's rev → retry DELETE → success.
    fetchImpl.mockImplementation(serverFetch);
    const result = await adapter.loadWorkspace(UUID);

    const methods = allMethodsOf(fetchImpl).slice(callsBeforeLoad);
    assert.deepEqual(methods, ["GET", "DELETE", "PUT", "GET"]);
    const putCalls = putCallsOf(fetchImpl);
    assert.equal(putCalls.length, 1, "one create-only PUT of the new content");
    const putHeaders = new Headers((putCalls[0]![1] as RequestInit).headers);
    assert.equal(putHeaders.get("If-None-Match"), "*", "PUT is create-only");
    assert.ok(result.success && result.value);
    assert.equal(result.value!.updatedAt, 2000, "load returns the NEW content");
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp);
    assert.equal(stamp!.discarded, false, "marker dropped");
    assert.equal(stamp!.confirmed, true, "stamp is a normal confirmed one");
  });

  it("T4 after a load resolves a marker with nothing in the cache, the next save creates the server copy", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });
    const serverFetch = fetchImpl.getMockImplementation()!;

    // Discard whose DELETE fails → marker on rev 5, cache cleared.
    fetchImpl.mockImplementation(
      async () => new Response("nope", { status: 500 }),
    );
    await adapter.clearWorkspace(UUID);
    const mark = await cache.getLiftStamp(UUID);
    assert.ok(mark && mark.discarded, "discard marker written");

    // Load: the DELETE now succeeds; nothing in the cache, so the load is empty.
    fetchImpl.mockImplementation(serverFetch);
    const result = await adapter.loadWorkspace(UUID);
    assert.equal(result.success && result.value, null);
    assert.equal(await cache.getLiftStamp(UUID), null, "marker dropped");
    assert.equal(server.has(UUID), false, "server copy deleted");

    // A save after that load must reach the server, as after any empty load.
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    const putCalls = putCallsOf(fetchImpl);
    assert.equal(putCalls.length, 1, "the save is sent");
    const putHeaders = new Headers((putCalls[0]![1] as RequestInit).headers);
    assert.equal(putHeaders.get("If-None-Match"), "*", "PUT is create-only");
    assert.equal(server.has(UUID), true, "server has the new copy");
  });

  it("T3 a load whose marker-DELETE fails again keeps the marker and returns the new cache entry without a PUT", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });

    // Discard whose DELETE fails → marker on rev 5.
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "DELETE")
          return new Response("network error", { status: 500 });
        return new Response("nope", { status: 500 });
      },
    );
    await adapter.clearWorkspace(UUID);
    const mark = await cache.getLiftStamp(UUID);
    assert.ok(mark && mark.discarded, "discard marker written");

    // Save new content; no load between the discard and the save.
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    const callsBeforeLoad = fetchImpl.mock.calls.length;

    // Load: server still at the marker's rev, but the DELETE fails again.
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "GET") {
          const doc = server.get(id)!;
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: doc.projectId,
              payload: doc.payload,
              updatedAt: doc.updatedAt,
            }),
            { status: 200, headers: { ETag: `"rev:${doc.rev}"` } },
          );
        }
        if (method === "DELETE")
          return new Response("network error", { status: 500 });
        return new Response("nope", { status: 500 });
      },
    );
    const result = await adapter.loadWorkspace(UUID);

    const methods = allMethodsOf(fetchImpl).slice(callsBeforeLoad);
    assert.deepEqual(methods, ["GET", "DELETE"]);
    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT sent");
    assert.ok(result.success && result.value);
    assert.equal(
      result.value!.updatedAt,
      2000,
      "load returns the NEW content from the cache",
    );
    const markAfter = await cache.getLiftStamp(UUID);
    assert.ok(markAfter && markAfter.discarded, "marker is still kept");
  });
});

describe("CachedEditorWorkspaceAdapter Item 15: identity reset", () => {
  it("after a 401 the user id is asked for again", async () => {
    const { defaultUserIdSource, resetCachedUserId } =
      await import("./http-editor-workspace.adapter");

    let userFetchCount = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        const href = String(url);
        if (href.includes("/api/auth/session")) {
          userFetchCount++;
          return new Response(JSON.stringify({ user: { sub: "user-1" } }), {
            status: 200,
          });
        }
        if (href.includes("/documents/workspace/")) {
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "GET") return new Response(null, { status: 401 });
          return new Response(null, { status: 500 });
        }
        return realFetch(url as never, init) as never;
      },
    ) as never;

    try {
      resetCachedUserId();
      const fetched = await defaultUserIdSource();
      assert.equal(fetched, "user-1");
      assert.equal(userFetchCount, 1, "session fetched once");

      const cache = new IDBEditorWorkspaceAdapter();
      const remote = new HttpEditorWorkspaceAdapter();
      const { logger } = warnCollector();
      const adapter = new CachedEditorWorkspaceAdapter(
        cache,
        remote,
        () => null,
        defaultUserIdSource,
        logger,
      );

      // The documents GET answers 401 → resetCachedUserId fires during load.
      await adapter.loadWorkspace(UUID);

      const again = await defaultUserIdSource();
      assert.equal(again, "user-1");
      assert.equal(userFetchCount, 2, "user id re-fetched after 401");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("a 401 on the catch-up PUT records no conflict, does not pause, and resets the cached user id", async () => {
    const { defaultUserIdSource, resetCachedUserId } =
      await import("./http-editor-workspace.adapter");

    let userFetchCount = 0;
    let putCount = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        const href = String(url);
        if (href.includes("/api/auth/session")) {
          userFetchCount++;
          return new Response(JSON.stringify({ user: { sub: "user-1" } }), {
            status: 200,
          });
        }
        if (href.includes("/documents/workspace/")) {
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "GET") {
            return new Response(
              JSON.stringify({
                kind: "workspace",
                id: UUID,
                projectId: UUID,
                payload: makeWorkspace(1000),
                updatedAt: 1000,
              }),
              { status: 200, headers: { ETag: '"rev:5"' } },
            );
          }
          putCount++;
          return new Response(null, { status: 401 });
        }
        return realFetch(url as never, init) as never;
      },
    ) as never;

    try {
      resetCachedUserId();
      const fetched = await defaultUserIdSource();
      assert.equal(fetched, "user-1");
      assert.equal(userFetchCount, 1, "session fetched once");

      const cache = new IDBEditorWorkspaceAdapter();
      const remote = new HttpEditorWorkspaceAdapter();
      const { logger, warns } = warnCollector();
      const adapter = new CachedEditorWorkspaceAdapter(
        cache,
        remote,
        () => null,
        defaultUserIdSource,
        logger,
      );

      // Confirmed stamp at the server's rev + dirty cache → the catch-up PUT.
      await cache.saveWorkspace(UUID, makeWorkspace(2000));
      await cache.setLiftStamp(UUID, {
        ownerId: "user-1",
        rev: 5,
        syncedUpdatedAt: 1000,
        confirmed: true,
      });

      await adapter.loadWorkspace(UUID);
      assert.equal(putCount, 1, "the catch-up PUT was sent");

      const rec = await cache.getConflicts();
      assert.equal(rec, null, "no conflict recorded for a 401");
      assert.ok(
        warns.some((w) => /catch-up PUT failed/.test(w)),
        "warning logged",
      );

      const again = await defaultUserIdSource();
      assert.equal(again, "user-1");
      assert.equal(userFetchCount, 2, "user id re-fetched after the 401 PUT");

      // Not paused: the next save still sends its PUT.
      await adapter.saveWorkspace(UUID, makeWorkspace(3000));
      await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
      assert.equal(putCount, 2, "not paused: the next save still PUTs");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("a 401 on the discard-marker read resets the cached user id", async () => {
    const { defaultUserIdSource, resetCachedUserId } =
      await import("./http-editor-workspace.adapter");

    const cache = new IDBEditorWorkspaceAdapter();
    const remote = new HttpEditorWorkspaceAdapter();
    const { logger } = warnCollector();
    resetCachedUserId();
    const adapter = new CachedEditorWorkspaceAdapter(
      cache,
      remote,
      () => null,
      defaultUserIdSource,
      logger,
    );
    // A re-read to a different user makes the discard marker (owner user-1)
    // foreign on the second load, so handleDiscardMarker must run only once.
    const handleDiscardSpy = vi.spyOn(
      adapter as unknown as {
        handleDiscardMarker: (...args: unknown[]) => Promise<unknown>;
      },
      "handleDiscardMarker",
    );

    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 0,
      confirmed: false,
      discarded: true,
    });

    // GET answers 401 → handleDiscardMarker's "keep marker" branch.
    let sessionFetchCount = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        const href = String(url);
        if (href.includes("/api/auth/session")) {
          sessionFetchCount++;
          const sub = sessionFetchCount === 1 ? "user-1" : "user-2";
          return new Response(JSON.stringify({ user: { sub } }), {
            status: 200,
          });
        }
        if (href.includes("/documents/workspace/")) {
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "GET") {
            return new Response(null, { status: 401 });
          }
          return new Response(null, { status: 500 });
        }
        return realFetch(url as never, init) as never;
      },
    ) as never;

    try {
      // First load: GET 401 → marker kept; resetCachedUserId should fire.
      await adapter.loadWorkspace(UUID);
      assert.ok(
        (await cache.getLiftStamp(UUID))?.discarded,
        "discard marker kept on 401",
      );
      assert.equal(sessionFetchCount, 1, "session fetched on first load");
      assert.equal(
        handleDiscardSpy.mock.calls.length,
        1,
        "handleDiscardMarker ran on the first load (own marker)",
      );

      // Second load: the cached id was reset, so it is re-fetched — and the
      // second fetch returns user-2, making the marker foreign. Only a re-read
      // to a different user explains handleDiscardMarker NOT running again.
      await adapter.loadWorkspace(UUID);
      assert.equal(
        sessionFetchCount,
        2,
        "user id re-fetched after 401 on discard marker read",
      );
      assert.equal(
        handleDiscardSpy.mock.calls.length,
        1,
        "second load skips handleDiscardMarker (re-read user user-2 is foreign)",
      );
      assert.equal(
        (await cache.getLiftStamp(UUID))?.ownerId,
        "user-1",
        "discard marker preserved, not adopted by the re-read user",
      );
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("CachedEditorWorkspaceAdapter Item 18: foreign stamp + save", () => {
  it("a foreign stamp and a 404: no lift", async () => {
    const { adapter, cache, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "other-user",
      rev: 9,
      syncedUpdatedAt: 500,
      confirmed: true,
    });

    await adapter.loadWorkspace(UUID);

    assert.equal(
      putCallsOf(fetchImpl).length,
      0,
      "no lift with foreign stamp + 404",
    );
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(
      stamp && stamp.ownerId === "other-user",
      "foreign stamp preserved",
    );
  });

  it("a foreign stamp: a save sends nothing", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "other-user",
      rev: 9,
      syncedUpdatedAt: 500,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 9, updatedAt: 500, projectId: UUID });

    await adapter.loadWorkspace(UUID);

    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT with foreign stamp");
  });

  it("an id that fails the pattern is skipped with a log and no request", async () => {
    const { adapter, cache, fetchImpl, warns } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    await adapter.loadWorkspace(BAD_ID);
    assert.equal(fetchImpl.mock.calls.length, 0);
    assert.ok(warns.some((w) => /skipped/.test(w)));
  });
});

describe("CachedEditorWorkspaceAdapter conflict recording (Item 4)", () => {
  it("each kind of conflict adds one record with where it happened and both revisions", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();

    // Load conflict (no stamp, cache differs): GET 200, cache has different entry.
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    server.set(UUID, {
      payload: makeWorkspace(2000),
      rev: 3,
      updatedAt: 2000,
      projectId: UUID,
    });
    await adapter.loadWorkspace(UUID);

    // Save conflict (409): stamp exists, save → PUT → 409.
    const {
      adapter: a2,
      cache: c2,
      server: s2,
      fetchImpl: f2,
    } = makeAdapters();
    await c2.saveWorkspace(UUID, makeWorkspace(1000));
    await c2.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    s2.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });
    await a2.loadWorkspace(UUID);
    s2.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 9,
      updatedAt: 1000,
      projectId: UUID,
    });
    f2.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "GET") {
          const doc = s2.get(id);
          if (!doc) return new Response(null, { status: 404 });
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: doc.projectId,
              payload: doc.payload,
              updatedAt: doc.updatedAt,
            }),
            { status: 200, headers: { ETag: `"rev:${doc.rev}"` } },
          );
        }
        if (method === "PUT")
          return new Response("conflict", {
            status: 409,
            headers: { ETag: '"rev:9"' },
          });
        return new Response("nope", { status: 500 });
      },
    );
    await a2.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    const rec = await cache.getConflicts();
    assert.ok(rec);
    assert.equal(rec.count, 2);
    const loadConflicts = rec.last.filter((e) => e.where === "load");
    assert.equal(loadConflicts.length, 1);
    assert.equal(loadConflicts[0]!.id, UUID);
    assert.equal(loadConflicts[0]!.stampRev, null);
    assert.equal(loadConflicts[0]!.serverRev, 3);
    const saveConflicts = rec.last.filter((e) => e.where === "save");
    assert.equal(saveConflicts.length, 1);
    assert.equal(saveConflicts[0]!.stampRev, 5);
    assert.equal(saveConflicts[0]!.serverRev, 9);
  });

  it("the record keeps the newest twenty and counts all", async () => {
    const { cache } = makeAdapters();
    for (let i = 0; i < 25; i++) {
      await cache.recordConflict({
        id: `id-${i}`,
        at: new Date().toISOString(),
        where: "load",
        stampRev: i,
        serverRev: i + 100,
      });
    }
    const rec = await cache.getConflicts();
    assert.ok(rec);
    assert.equal(rec.count, 25, "count tracks all");
    assert.equal(rec.last.length, 20, "last capped at 20");
    assert.equal(rec.last[0]!.id, "id-5", "first 5 dropped");
    assert.equal(rec.last[19]!.id, "id-24", "newest kept");
  });

  it("a failed record write does not fail load (dirty + moved conflict)", async () => {
    const { adapter, cache, server, warns } = makeAdapters();
    const dirtyWs = makeWorkspace(2000);
    await cache.saveWorkspace(UUID, dirtyWs);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 9,
      updatedAt: 2000,
      projectId: UUID,
    });

    // Cache is dirty (2000 != 1000) and server moved (9 != 5) → load conflict.
    vi.spyOn(cache, "recordConflict").mockImplementationOnce(async () => {
      throw new Error("storage error");
    });

    const result = await adapter.loadWorkspace(UUID);
    assert.ok(
      result.success && result.value,
      "load succeeds even if record write fails",
    );
    assert.ok(warns.some((w) => /conflict/.test(w)));
  });

  it("a failed record write does not fail save (409 conflict)", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID);

    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 9,
      updatedAt: 1000,
      projectId: UUID,
    });
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          String(url),
        );
        const id = match![2]!;
        if (method === "GET") {
          const doc = server.get(id);
          if (!doc) return new Response(null, { status: 404 });
          return new Response(
            JSON.stringify({
              kind: "workspace",
              id,
              projectId: doc.projectId,
              payload: doc.payload,
              updatedAt: doc.updatedAt,
            }),
            { status: 200, headers: { ETag: `"rev:${doc.rev}"` } },
          );
        }
        if (method === "PUT") return new Response("conflict", { status: 409 });
        if (method === "DELETE") return new Response(null, { status: 204 });
        return new Response("nope", { status: 500 });
      },
    );

    vi.spyOn(cache, "recordConflict").mockImplementationOnce(async () => {
      throw new Error("storage error");
    });

    const saveResult = await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    assert.ok(saveResult.success, "save succeeds even if record write fails");
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
  });
});

describe("CachedEditorWorkspaceAdapter Item 2: discard + timer", () => {
  it("a save scheduled before a discard never writes after it, even when a PUT was in flight", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 1, updatedAt: 1000, projectId: UUID });
    await adapter.loadWorkspace(UUID);

    const serverFetch = fetchImpl.getMockImplementation()!;
    let putCount = 0;
    let resolvePut!: (v: Response) => void;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const href = String(url);
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "PUT") {
          putCount++;
          return new Promise<Response>((res) => {
            resolvePut = (resp) => {
              const body = JSON.parse(init!.body as string);
              const id =
                /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
                  href,
                )![2]!;
              const doc = server.get(id) ?? {
                payload: body.payload,
                rev: 0,
                updatedAt: 0,
                projectId: body.projectId ?? null,
              };
              doc.rev = putCount + 1;
              doc.updatedAt = Date.now();
              doc.projectId = body.projectId ?? null;
              doc.payload = body.payload;
              server.set(id, doc);
              res(resp);
            };
          });
        }
        return serverFetch(
          url as string | URL | Request,
          init,
        ) as unknown as Response;
      },
    );

    // Save #1: timer armed, PUT #1 in flight.
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCount, 1, "PUT is in flight");

    // clearWorkspace must wait for the in-flight PUT (no re-timestamp).
    const cwSpy = vi.spyOn(cache, "clearWorkspace");
    const clearPromise = adapter.clearWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(
      cwSpy.mock.calls.length,
      0,
      "clearWorkspace waits for the in-flight write before clearing the cache",
    );
    // Resolve the in-flight PUT; the discard already bumped the epoch, so the
    // write must not stamp, and no further PUT may leave for the server.
    resolvePut(
      new Response(
        JSON.stringify({
          kind: "workspace",
          id: UUID,
          projectId: UUID,
          payload: {},
          updatedAt: 2000,
        }),
        { status: 200, headers: { ETag: '"rev:2"' } },
      ),
    );
    await clearPromise;
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    assert.equal(putCount, 1, "no PUT sent after the discard");
    assert.equal(server.has(UUID), false, "server copy deleted by clear");
    assert.equal(await cache.getLiftStamp(UUID), null, "no stamp left");
  });

  it("a load that catch-up stamps before the save timer fires sends the new rev on the next PUT", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });
    await adapter.loadWorkspace(UUID);

    // Save → timer armed but NOT fired.
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));

    // Load → catch-up PUT (rev 5 → 6) stamps the new rev.
    await adapter.loadWorkspace(UUID);

    // Advance the timer → second PUT.
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 2, "two PUTs (catch-up + timer)");
    const h2 = new Headers(puts[1]![1]!.headers);
    assert.equal(
      h2.get("If-Match"),
      '"rev:6"',
      "timer PUT carries the new rev",
    );
    assert.equal(warns.length, 0, "no warnings");
    const rec = await cache.getConflicts();
    assert.equal(rec?.count ?? 0, 0, "zero conflict records");
    assert.equal(adapter["pausedIds"].has(UUID), false, "id not paused");
  });
});

describe("CachedEditorWorkspaceAdapter Item 3: chained write + discard", () => {
  it("a discard during a chained second write waits for it and leaves no stamp", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 1, updatedAt: 1000, projectId: UUID });
    await adapter.loadWorkspace(UUID);

    // A fake fetch whose PUT returns a promise the test resolves later, so a
    // write is genuinely in flight while the discard lands.
    const serverFetch = fetchImpl.getMockImplementation()!;
    let putCount = 0;
    const resolvers: Array<(v: Response) => void> = [];
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const href = String(url);
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "PUT") {
          putCount++;
          const idx = putCount - 1;
          return new Promise<Response>((res) => {
            resolvers[idx] = (resp) => {
              const body = JSON.parse(init!.body as string);
              const match =
                /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(href)!;
              const id = match[2]!;
              const doc = server.get(id) ?? {
                payload: body.payload,
                rev: 0,
                updatedAt: 0,
                projectId: body.projectId ?? null,
              };
              doc.rev = putCount + 1;
              doc.updatedAt = Date.now();
              doc.projectId = body.projectId ?? null;
              doc.payload = body.payload;
              server.set(id, doc);
              res(resp);
            };
          });
        }
        return serverFetch(
          url as string | URL | Request,
          init,
        ) as unknown as Response;
      },
    );

    // Save #1: timer armed, PUT #1 in flight.
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCount, 1, "first PUT is in flight");

    // Schedule #2 while #1 is in flight; its timer fires and chains on #1.
    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    // Resolve #1 (it stamps rev 2); the chained #2 then sends PUT #2.
    resolvers[0](
      new Response(
        JSON.stringify({
          kind: "workspace",
          id: UUID,
          projectId: UUID,
          payload: {},
          updatedAt: 2000,
        }),
        { status: 200, headers: { ETag: '"rev:2"' } },
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(putCount, 2, "second PUT sent after first resolves");

    // Discard while #2 is in flight: clearWorkspace must WAIT for #2.
    const cwSpy = vi.spyOn(cache, "clearWorkspace");
    const clearPromise = adapter.clearWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(
      cwSpy.mock.calls.length,
      0,
      "clearWorkspace waits for the in-flight write before clearing the cache",
    );
    resolvers[1](
      new Response(
        JSON.stringify({
          kind: "workspace",
          id: UUID,
          projectId: UUID,
          payload: {},
          updatedAt: 3000,
        }),
        { status: 200, headers: { ETag: '"rev:3"' } },
      ),
    );
    await clearPromise;

    assert.equal(
      await cache.getLiftStamp(UUID),
      null,
      "no stamp after discard",
    );
    assert.equal(server.has(UUID), false, "server copy deleted");
    assert.equal(putCount, 2, "exactly two PUTs");
  });

  it("a stamp read that fails after the first PUT does not make the second PUT conflict", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 1, updatedAt: 1000, projectId: UUID });
    await adapter.loadWorkspace(UUID);

    // A fake fetch whose PUT returns a promise the test resolves later, so a
    // write is genuinely in flight while the second write chains on it. The
    // deferred PUT validates If-Match against the server rev (a stale rev is
    // a 409 conflict), just like the real server mock does.
    const serverFetch = fetchImpl.getMockImplementation()!;
    let putCount = 0;
    const resolvers: Array<(v: Response) => void> = [];
    const putIfMatches: (string | null)[] = [];
    const parseRev = (header: string | null): number | null => {
      if (!header) return null;
      const match = /^rev:(\d+)$/.exec(header.trim().replaceAll('"', ""));
      return match ? Number(match[1]) : null;
    };
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const href = String(url);
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "PUT") {
          putCount++;
          const idx = putCount - 1;
          putIfMatches[idx] = new Headers(init?.headers).get("If-Match");
          return new Promise<Response>((res) => {
            resolvers[idx] = (resp) => {
              const body = JSON.parse(init!.body as string);
              const match =
                /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(href)!;
              const id = match[2]!;
              const doc = server.get(id) ?? {
                payload: body.payload,
                rev: 0,
                updatedAt: 0,
                projectId: body.projectId ?? null,
              };
              const ifMatch = parseRev(putIfMatches[idx]);
              if (ifMatch !== null && ifMatch !== doc.rev) {
                res(new Response("conflict", { status: 409 }));
                return;
              }
              doc.rev = putCount + 1;
              doc.updatedAt = Date.now();
              doc.projectId = body.projectId ?? null;
              doc.payload = body.payload;
              server.set(id, doc);
              res(resp);
            };
          });
        }
        return serverFetch(url, init) as unknown as Response;
      },
    );

    // Save #1: timer armed, write #1 in flight.
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCount, 1, "first PUT is in flight");

    // Save #2 while #1 is still in flight; its timer fires and chains on #1.
    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    // Make the stamp read inside _doRemoteWrite #1 throw once the PUT
    // resolves — simulating the cache stamp read failing during the write.
    vi.spyOn(cache, "getLiftStamp").mockImplementationOnce(async () => {
      throw new Error("storage error");
    });

    // Resolve #1 (it confirmed rev 2). The chained write #2 then sends PUT #2;
    // with the fix write #1 no longer rejects, so its stamp of rev 2 is
    // visible to write #2.
    resolvers[0](
      new Response(
        JSON.stringify({
          kind: "workspace",
          id: UUID,
          projectId: UUID,
          payload: {},
          updatedAt: 2000,
        }),
        { status: 200, headers: { ETag: '"rev:2"' } },
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(putCount, 2, "second PUT is sent after first resolves");

    // Resolve #2. The deferred PUT validated Its If-Match against the server
    // rev (rev 2) when released; a stale rev would have answered 409.
    resolvers[1](
      new Response(
        JSON.stringify({
          kind: "workspace",
          id: UUID,
          projectId: UUID,
          payload: {},
          updatedAt: 3000,
        }),
        { status: 200, headers: { ETag: '"rev:3"' } },
      ),
    );
    await vi.advanceTimersByTimeAsync(0);

    assert.equal(
      putIfMatches[1],
      '"rev:2"',
      "PUT #2 carries the rev PUT #1 produced",
    );
    assert.equal(adapter["pausedIds"].has(UUID), false, "id not paused");
    const rec = await cache.getConflicts();
    assert.equal(rec?.count ?? 0, 0, "no conflict recorded");
  });

  it("a discard during an in-flight write whose clean-up DELETE fails leaves a marker, and the next load deletes the server copy and returns nothing", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 1, updatedAt: 1000, projectId: UUID });
    await adapter.loadWorkspace(UUID);

    const serverFetch = fetchImpl.getMockImplementation()!;
    let putCount = 0;
    let resolvePut!: (v: Response) => void;
    let allowDelete = true;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const href = String(url);
        const method = (init?.method ?? "GET").toUpperCase();
        const match = /\/api\/tenants\/(.+)\/documents\/workspace\/(.+)/.exec(
          href,
        );
        const id = match![2]!;
        if (method === "GET")
          return serverFetch(
            url as string | URL | Request,
            init,
          ) as unknown as Response;
        if (method === "PUT") {
          putCount++;
          return new Promise<Response>((res) => {
            resolvePut = (resp) => {
              const body = JSON.parse(init!.body as string);
              const doc = server.get(id) ?? {
                payload: body.payload,
                rev: 0,
                updatedAt: 0,
                projectId: body.projectId ?? null,
              };
              doc.rev = putCount + 1;
              doc.updatedAt = Date.now();
              doc.projectId = body.projectId ?? null;
              doc.payload = body.payload;
              server.set(id, doc);
              res(resp);
            };
          });
        }
        if (method === "DELETE") {
          if (!allowDelete)
            return new Response("network error", { status: 500 });
          const doc = server.get(id);
          const ifMatch = /^rev:(\d+)$/.exec(
            new Headers(init?.headers)
              .get("If-Match")
              ?.trim()
              .replaceAll('"', "") ?? "",
          );
          if (!doc) return new Response(null, { status: 404 });
          if (ifMatch && Number(ifMatch[1]) !== doc.rev)
            return new Response("conflict", {
              status: 412,
              headers: { ETag: `"rev:${doc.rev}"` },
            });
          server.delete(id);
          return new Response(null, { status: 204 });
        }
        return new Response("nope", { status: 500 });
      },
    );

    // PUT #1 in flight...
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCount, 1, "first PUT is in flight");

    // ...discard while it is in flight, with the clean-up DELETE offline.
    allowDelete = false;
    const clearPromise = adapter.clearWorkspace(UUID);
    resolvePut(
      new Response(
        JSON.stringify({
          kind: "workspace",
          id: UUID,
          projectId: UUID,
          payload: {},
          updatedAt: 2000,
        }),
        { status: 200, headers: { ETag: '"rev:2"' } },
      ),
    );
    await clearPromise;

    const mark = await cache.getLiftStamp(UUID);
    assert.ok(mark && mark.discarded, "discard marker written");
    assert.equal(
      mark!.rev,
      2,
      "marker carries the in-flight write's confirmed rev",
    );
    assert.equal(
      server.has(UUID),
      true,
      "server copy still there (clean-up DELETE failed)",
    );

    // Next load: GET 200, rev matches marker → retry DELETE → success.
    allowDelete = true;
    const result = await adapter.loadWorkspace(UUID);
    assert.equal(result.success && result.value, null, "load returns nothing");
    assert.equal(server.has(UUID), false, "server copy deleted on retry");
    assert.equal(await cache.getLiftStamp(UUID), null, "marker dropped");
  });
});

describe("CachedEditorWorkspaceAdapter Item 7: deleted-elsewhere", () => {
  it("a deleted-elsewhere with a dirty cache lifts it", async () => {
    const { adapter, cache, fetchImpl } = makeAdapters();
    // Cache has dirty workspace (updatedAt 2000), stamp (syncedUpdatedAt 1000).
    const dirtyWs = makeWorkspace(2000);
    await cache.saveWorkspace(UUID, dirtyWs);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });

    // Server has no document (404). Cache is dirty → lift.
    const result = await adapter.loadWorkspace(UUID);

    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 1, "one PUT to lift (dirty cache)");
    const headers = new Headers(puts[0]![1]!.headers);
    assert.equal(headers.get("If-None-Match"), "*", "createOnly lift");

    const rec = await cache.getConflicts();
    assert.equal(rec?.count ?? 0, 0, "no conflicts");
  });
});

describe("CachedEditorWorkspaceAdapter Item 10c: 412 browser copy + pause", () => {
  it("the lift 412 keeps the browser copy byte-identical and pauses", async () => {
    const { adapter, cache, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    const original = JSON.parse(JSON.stringify(ws));

    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET") return new Response(null, { status: 404 });
        if (method === "PUT") {
          return new Response("exists", {
            status: 412,
            headers: { ETag: '"rev:1"' },
          });
        }
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.loadWorkspace(UUID);

    const after = await cache.loadWorkspace(UUID);
    assert.ok(after.success && after.value);
    assert.deepEqual(after.value, original, "browser copy byte-identical");

    // A following save sends nothing (paused).
    const beforePuts = putCallsOf(fetchImpl).length;
    await adapter.saveWorkspace(UUID, makeWorkspace(2000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(
      putCallsOf(fetchImpl).length,
      beforePuts,
      "no PUT while paused",
    );
  });

  it("the first-save 412 keeps the browser copy byte-identical and pauses", async () => {
    const { adapter, cache, fetchImpl } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    const original = makeWorkspace(2000);

    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET") return new Response(null, { status: 404 });
        if (method === "PUT") {
          return new Response("exists", {
            status: 412,
            headers: { ETag: '"rev:1"' },
          });
        }
        return new Response("nope", { status: 500 });
      },
    );

    await adapter.loadWorkspace(UUID);
    await adapter.saveWorkspace(UUID, original);
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    const after = await cache.loadWorkspace(UUID);
    assert.ok(after.success && after.value);
    assert.deepEqual(after.value, original, "browser copy byte-identical");

    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCallsOf(fetchImpl).length, 1, "no second PUT while paused");
  });
});

/** Re-serialize an object with keys sorted descendant, recursively. */
function withDescendingKeys(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(withDescendingKeys);
  const entries = Object.entries(value).map(
    ([k, v]) => [k, withDescendingKeys(v)] as const,
  );
  entries.sort((a, b) => (a[0] > b[0] ? -1 : a[0] < b[0] ? 1 : 0));
  return Object.fromEntries(entries);
}

/**
 * Wrap a server fetch so that every GET response body is re-serialised with
 * object keys ordered descending at every level — as `jsonb` would on Postgres.
 */
function makeReorderedKeyServerFetch(
  store: Map<string, ServerDoc>,
  validProjects: Set<string> = new Set(),
): MockedFunction<typeof fetch> {
  const inner = makeServerFetch(store, validProjects);
  return vi.fn(async (url, init?) => {
    const resp = await inner(url, init);
    if (resp.status === 200) {
      const text = await resp.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return resp;
      }
      const reordered = withDescendingKeys(parsed);
      return new Response(JSON.stringify(reordered), {
        status: resp.status,
        headers: resp.headers,
      });
    }
    return resp;
  }) as MockedFunction<typeof fetch>;
}

function makeReorderedAdapters(options?: {
  tenantId?: string | null;
  userId?: string | null;
}): TestAdapters {
  const server = new Map<string, ServerDoc>();
  const fetchImpl = makeReorderedKeyServerFetch(server, new Set([UUID]));
  const cache = new IDBEditorWorkspaceAdapter();
  const remote = new HttpEditorWorkspaceAdapter(fetchImpl);
  const { warns, logger } = warnCollector();
  const tenantId = options?.tenantId !== undefined ? options.tenantId : null;
  const userId = options?.userId !== undefined ? options.userId : "user-1";
  const adapter = new CachedEditorWorkspaceAdapter(
    cache,
    remote,
    () => tenantId,
    () => Promise.resolve(userId),
    logger,
  );
  return { adapter, cache, remote, fetchImpl, warns, logger, server };
}

describe("payload comparison is independent of key order", () => {
  it("a first lift (browser copy, no stamp, server 404) ends confirmed and records no conflict", async () => {
    const { adapter, cache, fetchImpl } = makeReorderedAdapters();
    const ws = makeWorkspace(1000, UUID, {
      "a.ts": { content: "hello", isNew: true, dirty: false, updatedAt: 1000 },
      "z.ts": { content: "zzz", isNew: false, dirty: true, updatedAt: 1000 },
    });
    await cache.saveWorkspace(UUID, ws);

    // Server starts empty: initial GET is 404 (lift path), the PUT stores the
    // doc, and the confirming GET returns it with reordered keys.
    await adapter.loadWorkspace(UUID);

    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp written after lift");
    assert.equal(stamp!.confirmed, true);

    const rec = await cache.getConflicts();
    assert.equal(rec, null, "no conflict recorded");

    const methods = allMethodsOf(fetchImpl);
    assert.deepEqual(methods, ["GET", "PUT", "GET"]);
  });

  it("no stamp with server holding the same workspace reordered keys confirms and records no conflict", async () => {
    const { adapter, cache, server, warns } = makeReorderedAdapters();
    const ws = makeWorkspace(1000, UUID, {
      "a.ts": { content: "hello", isNew: true, dirty: false, updatedAt: 1000 },
      nested: { b: 1, a: 2, c: { z: 9, y: 8 } },
    });
    await cache.saveWorkspace(UUID, ws);
    // Server holds the SAME workspace, with keys reordered at every level.
    server.set(UUID, {
      payload: withDescendingKeys(ws),
      rev: 1,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID);
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp written");
    assert.equal(stamp!.confirmed, true);

    const rec = await cache.getConflicts();
    assert.equal(rec, null, "no conflict recorded");
    assert.equal(warns.length, 0, "no warnings");
  });

  it("a browser copy with an undefined property equals the server copy without it", async () => {
    const { adapter, cache, server, warns } = makeReorderedAdapters();
    const ws = makeWorkspace(1000, UUID, {
      "a.ts": { content: "hello", isNew: true, dirty: false, updatedAt: 1000 },
    });
    const withUndefined = {
      ...ws,
      extra: undefined,
      files: {
        ...ws.files,
        "a.ts": {
          ...((ws.files as Record<string, unknown>)["a.ts"] as Record<
            string,
            unknown
          >),
          ghost: undefined,
        },
      },
    } as unknown as PersistedEditorWorkspace;
    await cache.saveWorkspace(UUID, withUndefined);
    // Server holds the JSON round-trip: `undefined` properties dropped.
    server.set(UUID, {
      payload: JSON.parse(JSON.stringify(withUndefined)),
      rev: 1,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID);
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp written");
    assert.equal(stamp!.confirmed, true);

    const rec = await cache.getConflicts();
    assert.equal(rec, null, "no conflict recorded");
    assert.equal(warns.length, 0, "no warnings");
  });

  it("an undefined array element equals the null the server returns", async () => {
    const { adapter, cache, server, warns } = makeReorderedAdapters();
    const ws = makeWorkspace(1000, UUID, {
      "a.ts": { content: "hello", isNew: true, dirty: false, updatedAt: 1000 },
    });
    const withUndefinedElement = {
      ...ws,
      list: [1, undefined],
    } as PersistedEditorWorkspace;
    await cache.saveWorkspace(UUID, withUndefinedElement);
    // Server holds the JSON round-trip: `[1, undefined]` becomes `[1, null]`.
    server.set(UUID, {
      payload: JSON.parse(JSON.stringify(withUndefinedElement)),
      rev: 1,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID);
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp written");
    assert.equal(stamp!.confirmed, true);

    const rec = await cache.getConflicts();
    assert.equal(rec, null, "no conflict recorded");
    assert.equal(warns.length, 0, "no warnings");
  });

  it("a single truly different value records a conflict", async () => {
    const { adapter, cache, server, warns } = makeReorderedAdapters();
    const ws = makeWorkspace(1000, UUID, {
      "a.ts": { content: "hello", isNew: true, dirty: false, updatedAt: 1000 },
    });
    await cache.saveWorkspace(UUID, ws);
    const serverWs = {
      ...(withDescendingKeys(ws) as Record<string, unknown>),
      files: {
        "a.ts": {
          content: "DIFFERENT",
          isNew: true,
          dirty: false,
          updatedAt: 1000,
        },
      },
    };
    server.set(UUID, {
      payload: serverWs,
      rev: 1,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID);
    const stamp = await cache.getLiftStamp(UUID);
    assert.equal(stamp, null, "no stamp on conflict");

    const rec = await cache.getConflicts();
    assert.ok(rec && rec.count === 1, "conflict recorded");
    assert.equal(rec!.last[0]!.where, "load");
    assert.ok(warns.some((w) => /cache differs from server/.test(w)));
  });

  it("an inherited key name on the server copy still records a conflict (toString)", async () => {
    const { adapter, cache, server, warns } = makeReorderedAdapters();
    const browserWs = makeWorkspace(1000, UUID, {
      "a.ts": { content: "hello", isNew: true, dirty: false, updatedAt: 1000 },
    });
    await cache.saveWorkspace(UUID, browserWs);
    // Server copy differs ONLY in that its `files` holds a key named
    // `toString` with value `{}` — a name every plain object inherits.
    const serverWs = { ...browserWs, files: { toString: {} } };
    server.set(UUID, {
      payload: serverWs,
      rev: 1,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID);
    const stamp = await cache.getLiftStamp(UUID);
    assert.equal(stamp, null, "no stamp: the payloads differ");

    const rec = await cache.getConflicts();
    assert.ok(rec && rec.count === 1, "conflict recorded");
    assert.equal(rec!.last[0]!.where, "load");
    assert.ok(warns.some((w) => /cache differs from server/.test(w)));
  });

  it("an own __proto__ key does not equal the inherited prototype", async () => {
    const { adapter, cache, server, warns } = makeReorderedAdapters();
    // Browser copy: `files` holds ONLY an own `__proto__` key with value `{}`
    // (JSON.parse makes it an own property, unlike an object literal). Server
    // copy: `files` holds `a.ts` with a real entry. They differ, so a
    // conflict is recorded; `k in bObj` would read the inherited
    // `Object.prototype` (no enumerable keys) and wrongly call them equal.
    const browserWs = makeWorkspace(
      1000,
      UUID,
      JSON.parse('{"__proto__": {}}') as Record<string, unknown>,
    );
    await cache.saveWorkspace(UUID, browserWs);
    const serverWs = makeWorkspace(1000, UUID, {
      "a.ts": { content: "hello", isNew: true, dirty: false, updatedAt: 1000 },
    });
    server.set(UUID, {
      payload: serverWs,
      rev: 1,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID);
    const stamp = await cache.getLiftStamp(UUID);
    assert.equal(stamp, null, "no stamp: the payloads differ");

    const rec = await cache.getConflicts();
    assert.ok(rec && rec.count === 1, "conflict recorded");
    assert.equal(rec!.last[0]!.where, "load");
    assert.ok(warns.some((w) => /cache differs from server/.test(w)));
  });

  it("an unconfirmed stamp with a clean cache is confirmed when the server payload arrives reordered", async () => {
    const { adapter, cache, server, warns } = makeReorderedAdapters();
    const ws = makeWorkspace(1000, UUID, {
      "a.ts": { content: "hello", isNew: true, dirty: false, updatedAt: 1000 },
      nested: { b: 1, a: 2, c: { z: 9, y: 8 } },
    });
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: false,
    });
    // Server holds the SAME payload at the stamp's rev, keys reordered.
    server.set(UUID, {
      payload: withDescendingKeys(ws),
      rev: 1,
      updatedAt: 1000,
      projectId: UUID,
    });

    await adapter.loadWorkspace(UUID);
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp preserved");
    assert.equal(stamp!.confirmed, true, "stamp confirmed");
    assert.equal(stamp!.rev, 1, "stamp rev unchanged");
    assert.equal(warns.length, 0, "no warnings");
  });

  it("a dirty cache catch-up whose confirming GET returns the payload reordered ends confirmed without a mismatch warning", async () => {
    const { adapter, cache, server, warns } = makeReorderedAdapters();
    const ws = makeWorkspace(1000, UUID, {
      "a.ts": { content: "hello", isNew: true, dirty: false, updatedAt: 1000 },
      nested: { b: 1, a: 2, c: { z: 9, y: 8 } },
    });
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 1,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: withDescendingKeys(ws),
      rev: 1,
      updatedAt: 1000,
      projectId: UUID,
    });
    // The cache goes dirty after the stamp.
    const dirtyWs = makeWorkspace(2000, UUID, {
      "a.ts": { content: "hello2", isNew: true, dirty: true, updatedAt: 2000 },
      nested: { b: 1, a: 2, c: { z: 9, y: 8 } },
    });
    await cache.saveWorkspace(UUID, dirtyWs);

    await adapter.loadWorkspace(UUID);
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp preserved");
    assert.equal(stamp!.confirmed, true, "stamp confirmed");
    assert.equal(
      warns.some((w) => /catch-up payload mismatch/.test(w)),
      false,
      "no catch-up payload mismatch warning",
    );
  });
});

describe("invalid server payload is not cached", () => {
  it("server returns null payload with an empty browser: load returns cache result, nothing saved, no stamp", async () => {
    const { adapter, cache, fetchImpl } = makeAdapters();
    const saveSpy = vi.spyOn(cache, "saveWorkspace");
    // empty browser cache
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) =>
        new Response(
          JSON.stringify({
            kind: "workspace",
            id: UUID,
            projectId: UUID,
            payload: null,
            updatedAt: 1000,
          }),
          { status: 200, headers: { ETag: '"rev:1"' } },
        ),
    );

    const result = await adapter.loadWorkspace(UUID);
    assert.ok(result.success);
    assert.equal(result.value, null, "cache result (null)");

    const cached = await cache.loadWorkspace(UUID);
    assert.ok(cached.success);
    assert.equal(cached.value, null);
    assert.equal(await cache.getLiftStamp(UUID), null, "no stamp");
    assert.equal(await cache.getConflicts(), null, "no conflict");
    assert.equal(saveSpy.mock.calls.length, 0, "nothing saved");
  });

  it("server returns { schemaVersion: 2 }: the same", async () => {
    const { adapter, cache, fetchImpl } = makeAdapters();
    const saveSpy = vi.spyOn(cache, "saveWorkspace");
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) =>
        new Response(
          JSON.stringify({
            kind: "workspace",
            id: UUID,
            projectId: UUID,
            payload: { schemaVersion: 2, sessionId: UUID },
            updatedAt: 1000,
          }),
          { status: 200, headers: { ETag: '"rev:1"' } },
        ),
    );

    const result = await adapter.loadWorkspace(UUID);
    assert.ok(result.success);
    assert.equal(result.value, null, "cache result (null)");
    const cached = await cache.loadWorkspace(UUID);
    assert.ok(cached.success);
    assert.equal(cached.value, null);
    assert.equal(await cache.getLiftStamp(UUID), null, "no stamp");
    assert.equal(saveSpy.mock.calls.length, 0, "nothing saved");
  });

  it("browser copy present, no stamp, server { schemaVersion: 2 }: no conflict, no stamp, browser copy unchanged", async () => {
    const { adapter, cache, fetchImpl, warns } = makeAdapters();
    const browserWs = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, browserWs);
    const saveSpy = vi.spyOn(cache, "saveWorkspace");
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) =>
        new Response(
          JSON.stringify({
            kind: "workspace",
            id: UUID,
            projectId: UUID,
            payload: { schemaVersion: 2, sessionId: UUID },
            updatedAt: 1000,
          }),
          { status: 200, headers: { ETag: '"rev:1"' } },
        ),
    );

    const result = await adapter.loadWorkspace(UUID);
    assert.ok(result.success);
    assert.deepEqual(result.value, browserWs, "load returns the browser copy");

    const cached = await cache.loadWorkspace(UUID);
    assert.ok(cached.success);
    assert.equal(
      JSON.stringify(cached.value),
      JSON.stringify(browserWs),
      "browser copy unchanged",
    );
    assert.equal(await cache.getLiftStamp(UUID), null, "no stamp");
    assert.equal(await cache.getConflicts(), null, "no conflict");
    assert.equal(saveSpy.mock.calls.length, 0, "nothing saved");
    assert.ok(
      warns.some((w) => /skipped: invalid server payload/.test(w)),
      "warning logged",
    );
  });

  it("browser copy present, stamp confirmed at rev 5, server at rev 6 with { schemaVersion: 2 }: browser copy not overwritten, stamp unchanged", async () => {
    const { adapter, cache, fetchImpl, warns } = makeAdapters();
    const browserWs = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, browserWs);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    const saveSpy = vi.spyOn(cache, "saveWorkspace");
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) =>
        new Response(
          JSON.stringify({
            kind: "workspace",
            id: UUID,
            projectId: UUID,
            payload: { schemaVersion: 2, sessionId: UUID },
            updatedAt: 1000,
          }),
          { status: 200, headers: { ETag: '"rev:6"' } },
        ),
    );

    const result = await adapter.loadWorkspace(UUID);
    assert.ok(result.success);
    assert.deepEqual(result.value, browserWs, "load returns the browser copy");

    const cached = await cache.loadWorkspace(UUID);
    assert.ok(cached.success);
    assert.equal(
      JSON.stringify(cached.value),
      JSON.stringify(browserWs),
      "browser copy byte-identical to before",
    );
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp preserved");
    assert.equal(stamp!.rev, 5, "stamp rev unchanged");
    assert.equal(stamp!.confirmed, true, "stamp confirmation unchanged");
    assert.equal(saveSpy.mock.calls.length, 0, "nothing saved");
    assert.ok(
      warns.some((w) => /skipped: invalid server payload/.test(w)),
      "warning logged",
    );
  });

  it("server returns a string payload with an empty browser: load returns null, nothing saved, no stamp", async () => {
    const { adapter, cache, fetchImpl, warns } = makeAdapters();
    const saveSpy = vi.spyOn(cache, "saveWorkspace");
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) =>
        new Response(
          JSON.stringify({
            kind: "workspace",
            id: UUID,
            projectId: UUID,
            payload: "oops",
            updatedAt: 1000,
          }),
          { status: 200, headers: { ETag: '"rev:1"' } },
        ),
    );

    const result = await adapter.loadWorkspace(UUID);
    assert.ok(result.success);
    assert.equal(result.value, null, "cache result (null)");
    assert.equal(saveSpy.mock.calls.length, 0, "nothing saved");
    assert.equal(await cache.getLiftStamp(UUID), null, "no stamp");
    assert.equal(await cache.getConflicts(), null, "no conflict");
    assert.ok(
      warns.some((w) => /skipped: invalid server payload/.test(w)),
      "warning logged",
    );
  });
});

describe("a load running during a discard does not bring the workspace back", () => {
  it("T1: a load parked on its GET when the discard runs uploads nothing and answers null", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    // Browser copy W, no stamp, server empty.
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    assert.equal(await cache.getLiftStamp(UUID), null, "no stamp at start");

    // Park the load's server GET; later GETs see the (empty) server as 404.
    let getInFlight = false;
    let resolveGet!: (v: Response) => void;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && !getInFlight) {
          getInFlight = true;
          return new Promise((resolve) => {
            resolveGet = resolve as (v: Response) => void;
          }) as unknown as Response;
        }
        if (method === "GET") return new Response(null, { status: 404 });
        return new Response("nope", { status: 500 });
      },
    );

    const loadP = adapter.loadWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(getInFlight, true, "the load is parked on its GET");

    // The discard starts while the load waits on the server.
    const clearP = adapter.clearWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);

    // The GET answers 404 (the discarded server copy is gone).
    resolveGet(new Response(null, { status: 404 }));
    const [loadResult, clearResult] = await Promise.all([loadP, clearP]);
    assert.ok(clearResult.success, "the discard succeeded");

    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT was sent");
    assert.equal(server.has(UUID), false, "the server holds no copy");
    assert.equal(await cache.getLiftStamp(UUID), null, "no stamp");
    const cached = await cache.loadWorkspace(UUID);
    assert.ok(
      cached.success && cached.value === null,
      "the browser cache is empty",
    );
    assert.ok(
      loadResult.success && loadResult.value === null,
      "the load's result value is null",
    );
  });

  it("T2: a load parked on its catch-up PUT when the discard runs is undone and never confirmed", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    // Stamp rev 5 confirmed, browser copy dirty, server at rev 5.
    await cache.saveWorkspace(UUID, makeWorkspace(2000));
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });

    // Park the first PUT; everything else uses the real server fetch.
    const realFetch = fetchImpl.getMockImplementation()!;
    let putInFlight = false;
    let releasePut!: () => void;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "PUT" && !putInFlight) {
          putInFlight = true;
          await new Promise<void>((resolve) => {
            releasePut = resolve;
          });
        }
        return realFetch(url, init);
      },
    );

    const loadP = adapter.loadWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(putInFlight, true, "the load is parked on its catch-up PUT");

    // The discard starts while the PUT is in flight.
    const clearP = adapter.clearWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);

    // The PUT lands first (rev + 1); then the discard runs to its end.
    releasePut();
    const [loadResult, clearResult] = await Promise.all([loadP, clearP]);
    assert.ok(clearResult.success, "the discard succeeded");
    assert.ok(
      loadResult.success && loadResult.value === null,
      "the load's result value is null",
    );

    // However the two interleaved, the discarded workspace must not survive
    // as a confirmed copy: either it is gone from the server, or the undo
    // could not be confirmed and a discard marker was left instead.
    const stamp = await cache.getLiftStamp(UUID);
    if (server.has(UUID)) {
      assert.ok(
        stamp !== null && stamp.discarded === true,
        "a surviving server copy is only allowed with a discard marker",
      );
    }
    assert.ok(
      !(stamp !== null && stamp.confirmed === true),
      "no stamp with confirmed: true",
    );

    const cached = await cache.loadWorkspace(UUID);
    assert.ok(
      cached.success && cached.value === null,
      "the browser cache is empty",
    );

    // A following load must not bring anything back.
    const putsBefore = putCallsOf(fetchImpl).length;
    const next = await adapter.loadWorkspace(UUID);
    assert.ok(
      next.success && next.value === null,
      "the next load returns null",
    );
    const recached = await cache.loadWorkspace(UUID);
    assert.ok(
      recached.success && recached.value === null,
      "the next load re-caches nothing",
    );
    assert.equal(
      putCallsOf(fetchImpl).length,
      putsBefore,
      "the next load sends no PUT",
    );
  });
});

describe("round 3: a load and a discard of the same id", () => {
  /** Parks the FIRST request with this method until release() is called; everything else goes to the real mock server. */
  function parkFirst(
    fetchImpl: ReturnType<typeof makeAdapters>["fetchImpl"],
    parkedMethod: string,
  ) {
    const realFetch = fetchImpl.getMockImplementation()!;
    const state = { parked: false, release: () => {} };
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === parkedMethod && !state.parked) {
          state.parked = true;
          await new Promise<void>((resolve) => {
            state.release = resolve;
          });
        }
        return realFetch(url, init);
      },
    );
    return state;
  }

  it("a discard marker and a moved server copy: a load overtaken by a discard leaves the other device's copy alone", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    // Cache EMPTY, a discard marker at rev 5, the server copy moved to rev 6.
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 0,
      confirmed: false,
      discarded: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(3000),
      rev: 6,
      updatedAt: 3000,
      projectId: UUID,
    });
    const get = parkFirst(fetchImpl, "GET");

    const loadP = adapter.loadWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(get.parked, true, "the load is parked on its GET");

    const clearP = adapter.clearWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);

    get.release();
    const [loadResult, clearResult] = await Promise.all([loadP, clearP]);
    assert.ok(clearResult.success, "the discard succeeded");
    // The load stops before it drops the marker, so the discard deletes with
    // the marker's rev 5 and gets 412. (The second pass is pinned by the test
    // "a load overtaken while it drops a marker for a moved copy" below.)
    assert.equal(server.get(UUID)?.rev, 6, "the other device's copy survives");
    assert.ok(
      loadResult.success && loadResult.value === null,
      "the load's result value is null",
    );
    const c = await cache.loadWorkspace(UUID);
    assert.ok(c.success && c.value === null, "the cache is empty");
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp?.rev !== 6, "no stamp at the moved revision");
  });

  it("a discard that starts while a load still waits for the user id waits for that load, and nothing is cached again", async () => {
    const { cache, remote, fetchImpl, server, logger } = makeAdapters();
    let releaseUserId!: (id: string) => void;
    let userIdCalls = 0;
    const adapter = new CachedEditorWorkspaceAdapter(
      cache,
      remote,
      () => null,
      () => {
        userIdCalls += 1;
        if (userIdCalls === 1) {
          return new Promise<string>((resolve) => {
            releaseUserId = resolve;
          });
        }
        return Promise.resolve("user-1");
      },
      logger,
    );
    // Browser copy W, stamp confirmed at rev 5, server at rev 5.
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });
    const del = parkFirst(fetchImpl, "DELETE");

    const loadP = adapter.loadWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(userIdCalls === 1, true, "the load waits for the user id");
    assert.equal(
      fetchImpl.mock.calls.length,
      0,
      "no server request while the user id is pending",
    );

    const clearP = adapter.clearWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);

    releaseUserId("user-1");
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(0);
      del.release();
    }
    const [loadResult, clearResult] = await Promise.all([loadP, clearP]);
    assert.ok(clearResult.success, "the discard succeeded");
    assert.ok(
      loadResult.success && loadResult.value === null,
      "the load's result value is null",
    );

    const c = await cache.loadWorkspace(UUID);
    assert.ok(c.success && c.value === null, "the cache is empty");
    assert.equal(await cache.getLiftStamp(UUID), null, "no stamp");
    assert.equal(server.has(UUID), false, "the server copy is deleted");
    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT was sent");
  });

  it("a load overtaken before its catch-up sends no PUT", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    // As in T2: stamp rev 5 confirmed, browser copy dirty, server at rev 5.
    await cache.saveWorkspace(UUID, makeWorkspace(2000));
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });
    const get = parkFirst(fetchImpl, "GET");

    const loadP = adapter.loadWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(get.parked, true, "the load is parked on its GET");

    const clearP = adapter.clearWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);

    get.release();
    const [loadResult, clearResult] = await Promise.all([loadP, clearP]);
    assert.ok(clearResult.success, "the discard succeeded");
    assert.ok(
      loadResult.success && loadResult.value === null,
      "the load's result value is null",
    );

    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT was sent");
    const c = await cache.loadWorkspace(UUID);
    assert.ok(c.success && c.value === null, "the cache is empty");
    assert.equal(server.has(UUID), false, "the discard deleted rev 5");
  });

  it("a load overtaken with no stamp hands the server revision to the discard, which deletes that copy", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    // Cache EMPTY, no stamp, the server holds a copy at rev 3.
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 3,
      updatedAt: 1000,
      projectId: UUID,
    });
    const get = parkFirst(fetchImpl, "GET");

    const loadP = adapter.loadWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(get.parked, true, "the load is parked on its GET");

    const clearP = adapter.clearWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);

    get.release();
    const [loadResult, clearResult] = await Promise.all([loadP, clearP]);
    assert.ok(clearResult.success, "the discard succeeded");
    assert.ok(
      loadResult.success && loadResult.value === null,
      "the load's result value is null",
    );

    assert.equal(server.has(UUID), false, "the server copy is deleted");
    const c = await cache.loadWorkspace(UUID);
    assert.ok(c.success && c.value === null, "the cache is empty");
    assert.equal(await cache.getLiftStamp(UUID), null, "no stamp");

    const next = await adapter.loadWorkspace(UUID);
    assert.ok(
      next.success && next.value === null,
      "the next load returns null",
    );
    const recached = await cache.loadWorkspace(UUID);
    assert.ok(recached.success && recached.value === null, "still no cache");
  });

  // Pin: this test also passes on the old adapter (before the fix in this round).
  it("a load overtaken in a conflict (browser copy differs, no stamp) leaves the server copy: it is not this browser's to delete", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    // A dirty browser copy that differs from the server, no stamp.
    await cache.saveWorkspace(
      UUID,
      makeWorkspace(2000, UUID, {
        "a.ts": {
          content: "local",
          isNew: false,
          dirty: true,
          updatedAt: 2000,
        },
      }),
    );
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 3,
      updatedAt: 1000,
      projectId: UUID,
    });
    const get = parkFirst(fetchImpl, "GET");

    const loadP = adapter.loadWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(get.parked, true, "the load is parked on its GET");

    const clearP = adapter.clearWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);

    get.release();
    const [loadResult, clearResult] = await Promise.all([loadP, clearP]);
    assert.ok(clearResult.success, "the discard succeeded");
    assert.ok(
      loadResult.success && loadResult.value === null,
      "the load's result value is null",
    );

    assert.equal(server.get(UUID)?.rev, 3, "the server copy survives");
    const c = await cache.loadWorkspace(UUID);
    assert.ok(c.success && c.value === null, "the cache is empty");
    assert.equal(
      allMethodsOf(fetchImpl).includes("DELETE"),
      false,
      "no DELETE was sent",
    );
  });

  const WAIT_MS = 10_000;

  /** Parks EVERY request with this method; release(i) lets the i-th parked one go on to the real mock server. */
  function parkAll(
    fetchImpl: ReturnType<typeof makeAdapters>["fetchImpl"],
    parkedMethod: string,
  ) {
    const realFetch = fetchImpl.getMockImplementation()!;
    const releases: Array<() => void> = [];
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === parkedMethod) {
          await new Promise<void>((resolve) => {
            releases.push(resolve);
          });
        }
        return realFetch(url, init);
      },
    );
    return {
      count: () => releases.length,
      release: (i: number) => releases[i]!(),
    };
  }

  async function flush() {
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
  }

  async function assertCacheEmpty(cache: IDBEditorWorkspaceAdapter) {
    const c = await cache.loadWorkspace(UUID);
    assert.ok(c.success && c.value === null);
  }

  it("a discard does not wait for ever for a load whose request never answers", async () => {
    const { adapter, cache, server, fetchImpl, warns } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });
    const gets = parkAll(fetchImpl, "GET");

    const loadP = adapter.loadWorkspace(UUID);
    await flush();
    assert.equal(gets.count(), 1, "the load is parked on its GET");

    let clearDone = false;
    const clearP = adapter.clearWorkspace(UUID);
    void clearP.then(() => {
      clearDone = true;
    });
    await flush();
    assert.equal(clearDone, false, "the discard waits for the load");

    await vi.advanceTimersByTimeAsync(WAIT_MS);
    await flush();
    assert.equal(clearDone, true, "the discard gave up on the load");
    const clearResult = await clearP;
    assert.ok(clearResult.success, "the discard succeeded");
    await assertCacheEmpty(cache);
    assert.equal(server.has(UUID), false, "the server copy is deleted");
    assert.ok(
      warns.some((w) => w.includes("without the end of a load")),
      "a warning was logged",
    );

    gets.release(0);
    await flush();
    const loadResult = await loadP;
    assert.ok(
      loadResult.success && loadResult.value === null,
      "the late load answers null",
    );
    await assertCacheEmpty(cache);
    assert.equal(await cache.getLiftStamp(UUID), null, "no stamp");
    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT was sent");
  });

  it("a discard waits for EVERY load of the id, not only the latest", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    // Cache EMPTY, no stamp, the server holds a copy at rev 3.
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 3,
      updatedAt: 1000,
      projectId: UUID,
    });
    const gets = parkAll(fetchImpl, "GET");

    const load1 = adapter.loadWorkspace(UUID);
    await flush();
    const load2 = adapter.loadWorkspace(UUID);
    await flush();
    assert.equal(gets.count(), 2, "two GETs are parked");

    let clearDone = false;
    const clearP = adapter.clearWorkspace(UUID);
    void clearP.then(() => {
      clearDone = true;
    });
    await flush();

    gets.release(1); // the LATER load
    await flush();
    assert.equal(clearDone, false, "the first load is still running");

    gets.release(0);
    const [r1, r2, rc] = await Promise.all([load1, load2, clearP]);
    assert.ok(r1.success, "load1 succeeded");
    assert.ok(r2.success, "load2 succeeded");
    assert.ok(rc.success, "the discard succeeded");
    assert.ok(r1.value === null, "load1's value is null");
    assert.ok(r2.value === null, "load2's value is null");
    await assertCacheEmpty(cache);
    assert.equal(server.has(UUID), false, "the server copy is deleted");
  });

  it("a load started while a discard is still deleting waits for it and does not bring the copy back", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });
    const dels = parkAll(fetchImpl, "DELETE");

    const clearP = adapter.clearWorkspace(UUID);
    await flush();
    assert.equal(dels.count(), 1, "the discard is parked on its DELETE");

    let loadDone = false;
    const loadP = adapter.loadWorkspace(UUID);
    void loadP.then(() => {
      loadDone = true;
    });
    await flush();

    assert.equal(loadDone, false, "the load waits for the discard");
    assert.equal(
      allMethodsOf(fetchImpl).includes("GET"),
      false,
      "no GET was sent",
    );

    dels.release(0);
    const [loadResult, clearResult] = await Promise.all([loadP, clearP]);
    assert.ok(loadResult.success, "the load succeeded");
    assert.ok(clearResult.success, "the discard succeeded");
    assert.ok(loadResult.value === null, "the load's value is null");
    await assertCacheEmpty(cache);
    assert.equal(server.has(UUID), false, "the server copy is deleted");
    assert.equal(await cache.getLiftStamp(UUID), null, "no stamp");
  });

  it("a load does not wait for ever for a discard whose request never answers: it answers none and reads nothing", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });
    const dels = parkAll(fetchImpl, "DELETE");

    const clearP = adapter.clearWorkspace(UUID);
    await flush();
    assert.equal(dels.count(), 1, "the discard is parked on its DELETE");

    let loadDone = false;
    const loadP = adapter.loadWorkspace(UUID);
    void loadP.then(() => {
      loadDone = true;
    });
    await flush();
    assert.equal(loadDone, false, "the load waits for the discard");

    await vi.advanceTimersByTimeAsync(WAIT_MS);
    await flush();
    assert.equal(loadDone, true, "the load gave up on the discard");
    const loadResult = await loadP;
    assert.ok(
      loadResult.success && loadResult.value === null,
      "the load answers null",
    );
    assert.equal(
      allMethodsOf(fetchImpl).includes("GET"),
      false,
      "no GET was sent",
    );
    await assertCacheEmpty(cache);

    dels.release(0);
    await clearP;
  });

  it("a load with no stamp that outlives the discard's wait finishes the discard itself: the server copy it read is deleted", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    // Nothing in the browser, no stamp, the server holds rev 3.
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 3,
      updatedAt: 1000,
      projectId: UUID,
    });
    const gets = parkAll(fetchImpl, "GET");

    const loadP = adapter.loadWorkspace(UUID);
    await flush();
    assert.equal(gets.count(), 1, "the load is parked on its GET");

    let clearDone = false;
    const clearP = adapter.clearWorkspace(UUID);
    void clearP.then(() => {
      clearDone = true;
    });
    await flush();
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    await flush();
    assert.equal(clearDone, true, "the discard gave up on the load");
    assert.equal(
      server.has(UUID),
      true,
      "with no stamp the discard had no revision to delete with",
    );

    // The late answer: the load is overtaken, and no discard is running any
    // more to take the revision.
    gets.release(0);
    const loadResult = await loadP;
    await flush();
    assert.ok(
      loadResult.success && loadResult.value === null,
      "the load answers null",
    );
    assert.equal(server.has(UUID), false, "the server copy is deleted");
    await assertCacheEmpty(cache);
    assert.equal(await cache.getLiftStamp(UUID), null, "no stamp");

    const nextP = adapter.loadWorkspace(UUID);
    await flush();
    gets.release(1);
    const next = await nextP;
    assert.ok(next.success && next.value === null, "the next load is empty");
    await assertCacheEmpty(cache);
  });

  it("a load overtaken while it waits for the user id still reads the server, and the discard deletes the copy that has no stamp", async () => {
    const { cache, remote, fetchImpl, server, logger } = makeAdapters();
    let releaseUserId!: (id: string) => void;
    let userIdCalls = 0;
    const adapter = new CachedEditorWorkspaceAdapter(
      cache,
      remote,
      () => null,
      () => {
        userIdCalls += 1;
        if (userIdCalls === 1) {
          return new Promise<string>((resolve) => {
            releaseUserId = resolve;
          });
        }
        return Promise.resolve("user-1");
      },
      logger,
    );
    // Nothing in the browser, no stamp, the server holds rev 3.
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 3,
      updatedAt: 1000,
      projectId: UUID,
    });

    const loadP = adapter.loadWorkspace(UUID);
    await flush();
    assert.equal(userIdCalls, 1, "the load is parked on the user id");
    assert.equal(fetchImpl.mock.calls.length, 0, "no request yet");

    const clearP = adapter.clearWorkspace(UUID);
    await flush();
    releaseUserId("user-1");
    const [loadResult, clearResult] = await Promise.all([loadP, clearP]);

    assert.ok(clearResult.success, "the discard succeeded");
    assert.ok(
      loadResult.success && loadResult.value === null,
      "the load answers null",
    );
    assert.equal(server.has(UUID), false, "the server copy is deleted");
    await assertCacheEmpty(cache);
    assert.equal(await cache.getLiftStamp(UUID), null, "no stamp");
    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT was sent");
  });

  it("a load overtaken while it drops a discard marker does not open the id to a first upload", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    // Nothing in the browser, an own discard marker at rev 5, the server empty.
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 0,
      confirmed: false,
      discarded: true,
    });
    // Park the load where it drops the marker (its first stamp removal).
    const realSet = cache.setLiftStamp.bind(cache);
    const gate = { release: null as null | (() => void) };
    vi.spyOn(cache, "setLiftStamp").mockImplementation(async (id, stamp) => {
      if (stamp === null && gate.release === null) {
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
      }
      return realSet(id, stamp);
    });

    const loadP = adapter.loadWorkspace(UUID);
    await flush();
    assert.ok(gate.release !== null, "the load is parked on the marker drop");

    const clearP = adapter.clearWorkspace(UUID);
    await flush();
    gate.release!();
    const [loadResult, clearResult] = await Promise.all([loadP, clearP]);
    assert.ok(clearResult.success, "the discard succeeded");
    assert.ok(
      loadResult.success && loadResult.value === null,
      "the load answers null",
    );

    // A save from the editor that is still mounted, with no load in between:
    // it may be cached, but it must not be uploaded as a first copy.
    await adapter.saveWorkspace(UUID, makeWorkspace(5000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    await flush();
    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT was sent");
    assert.equal(server.has(UUID), false, "the server holds no copy");
  });

  it("a load overtaken while it drops a marker for a moved copy does not read that copy again: the other device's copy survives", async () => {
    const { adapter, cache, server } = makeAdapters();
    // Nothing in the browser, an own discard marker at rev 5, the server
    // copy moved to rev 6 on another device.
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 0,
      confirmed: false,
      discarded: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(3000),
      rev: 6,
      updatedAt: 3000,
      projectId: UUID,
    });
    const realSet = cache.setLiftStamp.bind(cache);
    const saveSpy = vi.spyOn(cache, "saveWorkspace");
    const gate = { release: null as null | (() => void) };
    vi.spyOn(cache, "setLiftStamp").mockImplementation(async (id, stamp) => {
      if (stamp === null && gate.release === null) {
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
      }
      return realSet(id, stamp);
    });

    const loadP = adapter.loadWorkspace(UUID);
    await flush();
    assert.ok(gate.release !== null, "the load is parked on the marker drop");

    const clearP = adapter.clearWorkspace(UUID);
    await flush();
    gate.release!();
    const [loadResult, clearResult] = await Promise.all([loadP, clearP]);
    assert.ok(clearResult.success, "the discard succeeded");
    assert.equal(server.get(UUID)?.rev, 6, "the other device's copy survives");
    assert.ok(
      loadResult.success && loadResult.value === null,
      "the load answers null",
    );
    assert.equal(saveSpy.mock.calls.length, 0, "nothing was cached");
    await assertCacheEmpty(cache);
  });

  it("a load that outlives a discard made under an org tenant deletes nothing on the server", async () => {
    const { cache, remote, fetchImpl, server, logger } = makeAdapters();
    let tenant: string | null = null;
    const adapter = new CachedEditorWorkspaceAdapter(
      cache,
      remote,
      () => tenant,
      () => Promise.resolve("user-1"),
      logger,
    );
    // Personal mode: nothing in the browser, no stamp, the server holds rev 3.
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 3,
      updatedAt: 1000,
      projectId: UUID,
    });
    const gets = parkAll(fetchImpl, "GET");

    const loadP = adapter.loadWorkspace(UUID);
    await flush();
    assert.equal(gets.count(), 1, "the load is parked on its GET");

    // The user switches to an organisation and discards there: cache only.
    tenant = "org-1";
    let clearDone = false;
    const clearP = adapter.clearWorkspace(UUID);
    void clearP.then(() => {
      clearDone = true;
    });
    await flush();
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    await flush();
    assert.equal(clearDone, true, "the discard gave up on the load");

    gets.release(0);
    const loadResult = await loadP;
    await flush();
    assert.ok(
      loadResult.success && loadResult.value === null,
      "the load answers null",
    );
    assert.equal(server.get(UUID)?.rev, 3, "the personal copy survives");
    assert.equal(
      allMethodsOf(fetchImpl).includes("DELETE"),
      false,
      "no DELETE was sent",
    );
  });

  it("a load that outlives the discard's wait leaves the copy alone while another load of the id is in flight", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 3,
      updatedAt: 1000,
      projectId: UUID,
    });
    const gets = parkAll(fetchImpl, "GET");

    const load1 = adapter.loadWorkspace(UUID);
    await flush();
    const clearP = adapter.clearWorkspace(UUID);
    await flush();
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    await flush();
    await clearP;

    // The user re-opens the id: a second load, parked on its own GET.
    const load2 = adapter.loadWorkspace(UUID);
    await flush();
    assert.equal(gets.count(), 2, "the second load is parked on its GET");

    gets.release(0);
    const r1 = await load1;
    await flush();
    assert.ok(r1.success && r1.value === null, "the first load answers null");
    assert.equal(
      allMethodsOf(fetchImpl).includes("DELETE"),
      false,
      "no DELETE was sent",
    );

    gets.release(1);
    const r2 = await load2;
    assert.ok(r2.success && r2.value !== null, "the second load adopts it");
    assert.equal(server.get(UUID)?.rev, 3, "the copy is still on the server");
    assert.equal((await cache.getLiftStamp(UUID))?.rev, 3, "stamped at rev 3");
  });
});

describe("CachedEditorWorkspaceAdapter pending conflicts", () => {
  it("a dirty-cache, server-moved load leaves a pending conflict with where 'load'; a clean load returns null", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const oldWs = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, oldWs);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: { ...oldWs, updatedAt: 2000 },
      rev: 9,
      updatedAt: 2000,
      projectId: UUID,
    });
    await cache.saveWorkspace(UUID, makeWorkspace(3000));

    await adapter.loadWorkspace(UUID);

    const pending = adapter.getPendingConflict(UUID);
    assert.ok(pending, "pending conflict recorded");
    assert.equal(pending!.where, "load");
    assert.equal(pending!.sessionId, UUID);
    assert.ok(pending!.at, "ISO time recorded");
    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT on conflict");

    // getPendingConflict returns a COPY, not the stored entry.
    pending!.where = "save";
    assert.equal(
      adapter.getPendingConflict(UUID)!.where,
      "load",
      "returns a copy",
    );

    // Clean load: cache back at the synced value, server back at the stamp
    // rev with the same payload → no conflict, pending emptied.
    await cache.saveWorkspace(UUID, oldWs);
    server.set(UUID, {
      payload: oldWs,
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });
    await adapter.loadWorkspace(UUID);
    assert.equal(adapter.getPendingConflict(UUID), null, "clean load empties");
    assert.equal(putCallsOf(fetchImpl).length, 0, "clean load sends no PUT");
  });

  it("a 412 on the timer PUT leaves a pending conflict with where 'save'", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    const ws = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, ws);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, { payload: ws, rev: 5, updatedAt: 1000, projectId: UUID });
    await adapter.loadWorkspace(UUID);
    assert.equal(adapter.getPendingConflict(UUID), null, "clean start");

    // Server moves; the debounced PUT answers 409 → conflict "save".
    server.set(UUID, {
      payload: makeWorkspace(2000),
      rev: 9,
      updatedAt: 2000,
      projectId: UUID,
    });
    await adapter.saveWorkspace(UUID, makeWorkspace(3000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);

    const pending = adapter.getPendingConflict(UUID);
    assert.ok(pending, "save conflict pending");
    assert.equal(pending!.where, "save");

    // Paused: a further save sends no PUT.
    await adapter.saveWorkspace(UUID, makeWorkspace(4000));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCallsOf(fetchImpl).length, 1, "no second PUT while paused");
  });

  it("subscribe fires once when the entry is added and once when removed by clearWorkspace; unsubscribe stops it", async () => {
    const { adapter, cache, server } = makeAdapters();
    let fires = 0;
    const unsubscribe = adapter.subscribe(() => {
      fires += 1;
    });

    const oldWs = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, oldWs);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: { ...oldWs, updatedAt: 2000 },
      rev: 9,
      updatedAt: 2000,
      projectId: UUID,
    });
    await cache.saveWorkspace(UUID, makeWorkspace(3000));
    await adapter.loadWorkspace(UUID);
    assert.equal(fires, 1, "fired on add");

    await adapter.clearWorkspace(UUID);
    assert.equal(fires, 2, "fired on removal");
    assert.equal(adapter.getPendingConflict(UUID), null, "cleared");

    unsubscribe();

    // A new conflict after unsubscribing does not fire the listener again.
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: makeWorkspace(2000),
      rev: 9,
      updatedAt: 2000,
      projectId: UUID,
    });
    await cache.saveWorkspace(UUID, makeWorkspace(3000));
    await adapter.loadWorkspace(UUID);
    assert.ok(adapter.getPendingConflict(UUID), "conflict re-added");
    assert.equal(fires, 2, "no fire after unsubscribe");
  });

  it("a second loadWorkspace that no longer conflicts empties the pending entry and fires the listener", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    let fires = 0;
    adapter.subscribe(() => {
      fires += 1;
    });

    const oldWs = makeWorkspace(1000);
    await cache.saveWorkspace(UUID, oldWs);
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    server.set(UUID, {
      payload: { ...oldWs, updatedAt: 2000 },
      rev: 9,
      updatedAt: 2000,
      projectId: UUID,
    });
    await cache.saveWorkspace(UUID, makeWorkspace(3000));
    await adapter.loadWorkspace(UUID);
    assert.ok(adapter.getPendingConflict(UUID), "conflict pending");
    assert.equal(fires, 1);

    // Fix the server up to the stamp rev; the dirty cache catch-up PUT then
    // succeeds, so the load no longer conflicts.
    server.set(UUID, {
      payload: makeWorkspace(3000),
      rev: 5,
      updatedAt: 3000,
      projectId: UUID,
    });
    await adapter.loadWorkspace(UUID);
    assert.equal(adapter.getPendingConflict(UUID), null, "emptied");
    assert.equal(fires, 2, "fired on removal");
    assert.equal(putCallsOf(fetchImpl).length, 1, "catch-up PUT only");
  });
});

describe("CachedEditorWorkspaceAdapter keepThisDeviceCopy", () => {
  /** Dirty browser copy + moved server, paused with a pending "load" conflict. */
  async function makeConflict() {
    const made = makeAdapters();
    const oldWs = makeWorkspace(1000);
    await made.cache.saveWorkspace(UUID, oldWs);
    await made.cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    const serverWs = makeWorkspace(2000);
    made.server.set(UUID, {
      payload: serverWs,
      rev: 9,
      updatedAt: 2000,
      projectId: UUID,
    });
    const localWs = makeWorkspace(3000);
    await made.cache.saveWorkspace(UUID, localWs);
    await made.adapter.loadWorkspace(UUID);
    assert.ok(made.adapter.getPendingConflict(UUID), "conflict pending");
    return { ...made, serverWs, localWs };
  }

  it("happy path: one PUT with the browser payload and the server's rev, stamped, unpaused, subscriber fired", async () => {
    const { adapter, cache, server, fetchImpl, localWs } = await makeConflict();
    let fires = 0;
    adapter.subscribe(() => {
      fires += 1;
    });

    const result = await adapter.keepThisDeviceCopy(UUID);
    assert.ok(result.success, "resolve succeeds");

    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 1, "exactly one PUT");
    const headers = new Headers(puts[0]![1]!.headers);
    assert.equal(headers.get("If-Match"), '"rev:9"', "If-Match of server rev");
    const body = JSON.parse(puts[0]![1]!.body as string);
    assert.deepEqual(body.payload, localWs, "PUT carries the browser payload");
    assert.equal(body.projectId, UUID);

    assert.deepEqual(
      server.get(UUID)!.payload,
      localWs,
      "server copy replaced",
    );
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp written");
    assert.equal(stamp!.rev, 10, "stamp rev is the PUT's new rev");
    assert.equal(
      stamp!.syncedUpdatedAt,
      localWs.updatedAt,
      "browser updatedAt",
    );
    assert.equal(stamp!.confirmed, true, "confirmed by the read-back GET");

    assert.equal(adapter.getPendingConflict(UUID), null, "pending cleared");
    assert.equal(fires, 1, "subscriber fired");

    // No longer paused: a following save + debounce sends a PUT.
    await adapter.saveWorkspace(UUID, makeWorkspace(3100));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    const putsAfter = putCallsOf(fetchImpl);
    assert.equal(putsAfter.length, 2, "save after resolve sends a PUT");
    const headersAfter = new Headers(putsAfter[1]![1]!.headers);
    assert.equal(headersAfter.get("If-Match"), '"rev:10"', "new rev carried");
  });

  it("the server moves again between the read and the PUT: failure, pending stays, still paused, copies untouched", async () => {
    const { adapter, cache, server, fetchImpl, serverWs, localWs } =
      await makeConflict();
    const original = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? "GET").toUpperCase() === "PUT") {
          return new Response("conflict", {
            status: 412,
            headers: { ETag: '"rev:10"' },
          });
        }
        return original(url, init);
      },
    );

    const result = await adapter.keepThisDeviceCopy(UUID);
    assert.ok(!result.success, "resolve fails");
    assert.ok(adapter.getPendingConflict(UUID), "pending stays");

    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value);
    assert.deepEqual(browser.value, localWs, "browser copy byte-identical");
    assert.deepEqual(
      server.get(UUID)!.payload,
      serverWs,
      "server copy untouched",
    );

    // Still paused: a later save sends NO PUT (beyond the resolve's own one).
    const putsBefore = putCallsOf(fetchImpl).length;
    await adapter.saveWorkspace(UUID, makeWorkspace(3100));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(
      putCallsOf(fetchImpl).length,
      putsBefore,
      "no PUT while still paused",
    );
  });

  it("the server read fails (503): failure, nothing changed, zero PUTs", async () => {
    const { adapter, cache, server, fetchImpl, serverWs, localWs } =
      await makeConflict();
    const original = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? "GET").toUpperCase() === "GET") {
          return new Response("unavailable", { status: 503 });
        }
        return original(url, init);
      },
    );

    const result = await adapter.keepThisDeviceCopy(UUID);
    assert.ok(!result.success, "resolve fails");
    assert.ok(adapter.getPendingConflict(UUID), "pending stays");

    assert.equal(putCallsOf(fetchImpl).length, 0, "zero PUTs");
    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value !== null);
    assert.deepEqual(browser.value, localWs, "browser copy untouched");
    assert.deepEqual(
      server.get(UUID)!.payload,
      serverWs,
      "server copy untouched",
    );

    // Still paused.
    await adapter.saveWorkspace(UUID, makeWorkspace(3100));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCallsOf(fetchImpl).length, 0, "still paused, no PUT");
  });

  it("setLiftStamp throws: failure, pending stays, browser copy unchanged, the server holds the browser copy; a second call succeeds", async () => {
    const { adapter, cache, server, localWs } = await makeConflict();
    vi.spyOn(cache, "setLiftStamp").mockRejectedValueOnce(
      new Error("idb down"),
    );

    const first = await adapter.keepThisDeviceCopy(UUID);
    assert.ok(!first.success, "resolve fails");
    assert.ok(adapter.getPendingConflict(UUID), "pending stays");

    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value !== null);
    assert.deepEqual(browser.value, localWs, "browser copy unchanged");
    assert.deepEqual(
      server.get(UUID)!.payload,
      localWs,
      "server holds the browser copy",
    );

    const second = await adapter.keepThisDeviceCopy(UUID);
    assert.ok(second.success, "second resolve succeeds");
    assert.equal(adapter.getPendingConflict(UUID), null, "pending cleared");
  });

  it("race with a save issued while the resolve is parked: the browser keeps the newer value, the server never holds a mix, no second conflict", async () => {
    const { adapter, cache, server, fetchImpl, localWs } = await makeConflict();
    const newerWs = makeWorkspace(4000);
    const original = fetchImpl.getMockImplementation()!;
    let releasePut!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    let putArrived!: () => void;
    const putArrivedPromise = new Promise<void>((resolve) => {
      putArrived = resolve;
    });
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? "GET").toUpperCase() === "PUT") {
          putArrived();
          await gate;
        }
        return original(url, init);
      },
    );

    const resolving = adapter.keepThisDeviceCopy(UUID);
    await putArrivedPromise;
    // The user types while the resolve is parked in its PUT.
    await adapter.saveWorkspace(UUID, newerWs);
    releasePut();
    const result = await resolving;

    assert.ok(result.success, "resolve succeeds");
    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value !== null);
    assert.equal(
      browser.value!.updatedAt,
      newerWs.updatedAt,
      "browser cache holds the NEWER value",
    );

    const matches = (a: unknown, b: unknown) => {
      try {
        assert.deepEqual(a, b);
        return true;
      } catch {
        return false;
      }
    };
    const serverPayload = server.get(UUID)!.payload;
    assert.ok(
      matches(serverPayload, localWs) || matches(serverPayload, newerWs),
      "server holds either value, never a mix",
    );
    assert.equal(
      adapter.getPendingConflict(UUID),
      null,
      "no second conflict recorded",
    );
    const rec = await cache.getConflicts();
    assert.equal(rec!.count, 1, "still exactly one conflict in the log");

    // The debounced PUT carries the newer value; still no conflict.
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.ok(
      matches(server.get(UUID)!.payload, localWs) ||
        matches(server.get(UUID)!.payload, newerWs),
      "server holds either value after the debounce, never a mix",
    );
    assert.equal(adapter.getPendingConflict(UUID), null);
  });
});

describe("CachedEditorWorkspaceAdapter useOtherDeviceCopy", () => {
  /** Dirty browser copy + moved server, paused with a pending "load" conflict. */
  async function makeConflict() {
    const made = makeAdapters();
    const oldWs = makeWorkspace(1000);
    await made.cache.saveWorkspace(UUID, oldWs);
    await made.cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    const serverWs = makeWorkspace(2000);
    made.server.set(UUID, {
      payload: serverWs,
      rev: 9,
      updatedAt: 2000,
      projectId: UUID,
    });
    const localWs = makeWorkspace(3000);
    await made.cache.saveWorkspace(UUID, localWs);
    await made.adapter.loadWorkspace(UUID);
    assert.ok(made.adapter.getPendingConflict(UUID), "conflict pending");
    return { ...made, serverWs, localWs };
  }

  it("happy path: browser copy replaced by the server payload, stamped confirmed, zero PUTs, unpaused", async () => {
    const { adapter, cache, fetchImpl, serverWs } = await makeConflict();
    let fires = 0;
    adapter.subscribe(() => {
      fires += 1;
    });

    const result = await adapter.useOtherDeviceCopy(UUID);
    assert.ok(result.success, "resolve succeeds");

    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value);
    assert.deepEqual(
      browser.value,
      serverWs,
      "browser copy replaced by the server payload",
    );
    assert.equal(putCallsOf(fetchImpl).length, 0, "zero PUTs");

    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp written");
    assert.equal(stamp!.rev, 9, "stamp rev is the server rev");
    assert.equal(
      stamp!.syncedUpdatedAt,
      serverWs.updatedAt,
      "server updatedAt",
    );
    assert.equal(stamp!.confirmed, true, "confirmed immediately");

    assert.equal(adapter.getPendingConflict(UUID), null, "pending cleared");
    assert.equal(fires, 1, "subscriber fired");

    // The port's requirement: a save before the caller loads again is
    // refused with a Conflict and writes nothing.
    const refused = await adapter.saveWorkspace(UUID, makeWorkspace(3200));
    assert.ok(!refused.success, "save refused before the reload");
    assert.equal(refused.error.kind, "Conflict");
    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT before the reload");
    await adapter.loadWorkspace(UUID);

    // No longer paused: a following save + debounce sends a PUT with the new rev.
    await adapter.saveWorkspace(UUID, makeWorkspace(3200));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 1, "save after resolve sends a PUT");
    const headers = new Headers(puts[0]![1]!.headers);
    assert.equal(headers.get("If-Match"), '"rev:9"', "new rev carried");
  });

  it("the server read fails (503): failure, browser copy and conflict untouched", async () => {
    const { adapter, cache, fetchImpl, localWs } = await makeConflict();
    const original = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? "GET").toUpperCase() === "GET") {
          return new Response("unavailable", { status: 503 });
        }
        return original(url, init);
      },
    );

    const result = await adapter.useOtherDeviceCopy(UUID);
    assert.ok(!result.success, "resolve fails");
    assert.ok(adapter.getPendingConflict(UUID), "pending stays");

    assert.equal(putCallsOf(fetchImpl).length, 0, "zero PUTs");
    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value !== null);
    assert.deepEqual(browser.value, localWs, "browser copy untouched");

    // Still paused.
    await adapter.saveWorkspace(UUID, makeWorkspace(3200));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCallsOf(fetchImpl).length, 0, "still paused, no PUT");
  });

  it("the server payload has schemaVersion 2: failure, browser copy untouched", async () => {
    const { adapter, cache, server, fetchImpl, localWs, warns } =
      await makeConflict();
    server.set(UUID, {
      payload: { schemaVersion: 2 } as unknown as ReturnType<
        typeof makeWorkspace
      >,
      rev: 9,
      updatedAt: 2000,
      projectId: UUID,
    });

    const result = await adapter.useOtherDeviceCopy(UUID);
    assert.ok(!result.success, "resolve fails");
    assert.ok(adapter.getPendingConflict(UUID), "pending stays");
    assert.ok(
      warns.some((w) => w.includes("invalid server payload")),
      "warn logged",
    );

    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value !== null);
    assert.deepEqual(browser.value, localWs, "browser copy untouched");
    assert.equal(putCallsOf(fetchImpl).length, 0, "zero PUTs");
  });

  it("setLiftStamp rejects: failure, the browser copy keeps the server copy, the choice is paused as not recorded", async () => {
    const { adapter, cache, fetchImpl, localWs, serverWs } =
      await makeConflict();
    vi.spyOn(cache, "setLiftStamp").mockRejectedValueOnce(
      new Error("idb down"),
    );

    const result = await adapter.useOtherDeviceCopy(UUID);
    assert.ok(!result.success, "resolve fails");
    assert.equal(adapter.getPendingConflict(UUID), null, "choice withdrawn");
    assert.equal(
      adapter.getSyncPause(UUID)?.reason,
      "choice-not-recorded",
      "paused as choice-not-recorded",
    );

    // The browser copy is NOT put back: it holds the server copy now.
    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value !== null);
    assert.deepEqual(
      browser.value,
      serverWs,
      "browser copy keeps the server copy",
    );
    assert.notDeepEqual(browser.value, localWs, "not the previous value");

    // The reload guard: a save is refused with a Conflict until a load ran.
    const refused = await adapter.saveWorkspace(UUID, makeWorkspace(3200));
    assert.ok(!refused.success, "save refused");
    assert.equal(refused.error.kind, "Conflict");
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT at all");
  });

  it("cache.saveWorkspace fails: failure, previous browser copy untouched", async () => {
    const { adapter, cache, localWs } = await makeConflict();
    vi.spyOn(cache, "saveWorkspace").mockResolvedValueOnce({
      success: false,
      error: { kind: "SerializationFailed", message: "idb down" },
    } as unknown as Awaited<ReturnType<typeof cache.saveWorkspace>>);

    const result = await adapter.useOtherDeviceCopy(UUID);
    assert.ok(!result.success, "resolve fails");
    assert.ok(adapter.getPendingConflict(UUID), "pending stays");

    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value !== null);
    assert.deepEqual(browser.value, localWs, "browser copy untouched");
  });
});

describe("CachedEditorWorkspaceAdapter satisfies EditorWorkspaceConflictPort", () => {
  it("an adapter typed as the port exposes exactly the four conflict methods", () => {
    const { adapter } = makeAdapters();
    const asPort = adapter satisfies EditorWorkspaceConflictPort;
    assert.equal(typeof asPort.getPendingConflict, "function");
    assert.equal(typeof asPort.subscribe, "function");
    assert.equal(typeof asPort.keepThisDeviceCopy, "function");
    assert.equal(typeof asPort.useOtherDeviceCopy, "function");
  });
});

describe("workspace conflict resolves: backup, one at a time, discard", () => {
  /** The brief's set-up for a pending load conflict. */
  async function pendingConflict() {
    const made = makeAdapters();
    const browserCopy = makeWorkspace(3000);
    const serverCopy = makeWorkspace(2000);
    await made.cache.saveWorkspace(UUID, makeWorkspace(1000));
    await made.cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    made.server.set(UUID, {
      payload: serverCopy,
      rev: 9,
      updatedAt: 2000,
      projectId: UUID,
    });
    await made.cache.saveWorkspace(UUID, browserCopy);
    await made.adapter.loadWorkspace(UUID);
    assert.ok(made.adapter.getPendingConflict(UUID), "conflict pending");
    return { ...made, browserCopy, serverCopy };
  }

  /** Wraps fetchImpl so the FIRST GET after the set-up parks on a gate. */
  function parkFirstGet(fetchImpl: TestAdapters["fetchImpl"]) {
    const original = fetchImpl.getMockImplementation()!;
    let parked = false;
    let getArrived!: () => void;
    const arrived = new Promise<void>((resolve) => {
      getArrived = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && !parked) {
          parked = true;
          getArrived();
          await gate;
        }
        return original(url, init);
      },
    );
    return { release, arrived };
  }

  /** Wraps fetchImpl so the FIRST PUT parks and reports its arrival. */
  function parkFirstPut(fetchImpl: TestAdapters["fetchImpl"]) {
    const original = fetchImpl.getMockImplementation()!;
    let parked = false;
    let putArrived!: () => void;
    const arrived = new Promise<void>((resolve) => {
      putArrived = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "PUT" && !parked) {
          parked = true;
          putArrived();
          await gate;
        }
        return original(url, init);
      },
    );
    return { release, arrived };
  }

  const deepEq = (a: unknown, b: unknown): boolean => {
    try {
      assert.deepEqual(a, b);
      return true;
    } catch {
      return false;
    }
  };

  const countGets = (fetchImpl: TestAdapters["fetchImpl"]): number =>
    fetchImpl.mock.calls.filter(
      (c) => (c[1]?.method ?? "GET").toUpperCase() === "GET",
    ).length;

  it("keep: the losing server copy is backed up before the PUT", async () => {
    const { adapter, cache, fetchImpl, server, browserCopy, serverCopy } =
      await pendingConflict();
    const backupSpy = vi.spyOn(cache, "addConflictBackup");

    const result = await adapter.keepThisDeviceCopy(UUID);
    assert.ok(result.success, "resolve succeeds");

    const backups = await adapter.listConflictBackups(UUID);
    assert.ok(backups.success);
    assert.equal(backups.value!.length, 1, "one backup");
    assert.equal(backups.value![0]!.lost, "other-device");
    assert.equal(backups.value![0]!.serverRev, 9);
    assert.equal(backups.value![0]!.ownerId, "user-1");
    assert.deepEqual(backups.value![0]!.workspace, serverCopy);

    assert.deepEqual(
      server.get(UUID)!.payload,
      browserCopy,
      "the server holds the browser copy",
    );

    // The backup write happened BEFORE the PUT.
    const putIndex = fetchImpl.mock.calls.findIndex(
      (c) => (c[1]?.method ?? "GET").toUpperCase() === "PUT",
    );
    assert.ok(putIndex >= 0, "a PUT was sent");
    assert.ok(
      backupSpy.mock.invocationCallOrder[0]! <
        fetchImpl.mock.invocationCallOrder[putIndex]!,
      "the backup was written before the PUT",
    );
  });

  it("keep: no backup, no PUT — a failed backup changes nothing", async () => {
    const { adapter, cache, fetchImpl, server, serverCopy } =
      await pendingConflict();
    vi.spyOn(cache, "addConflictBackup").mockResolvedValueOnce({
      success: false,
      error: { kind: "StorageQuotaExceeded", message: "x" },
    } as unknown as Awaited<ReturnType<typeof cache.addConflictBackup>>);

    const result = await adapter.keepThisDeviceCopy(UUID);
    assert.ok(!result.success, "resolve fails");
    assert.ok(adapter.getPendingConflict(UUID), "pending stays");
    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT was sent");
    assert.equal(server.get(UUID)!.rev, 9, "server copy still at rev 9");
    assert.deepEqual(
      server.get(UUID)!.payload,
      serverCopy,
      "server copy untouched",
    );
  });

  it("other: the losing browser copy is backed up before the cache is overwritten", async () => {
    const { adapter, cache, browserCopy, serverCopy } = await pendingConflict();
    const backupSpy = vi.spyOn(cache, "addConflictBackup");
    const saveSpy = vi.spyOn(cache, "saveWorkspace");

    const result = await adapter.useOtherDeviceCopy(UUID);
    assert.ok(result.success, "resolve succeeds");

    const backups = await adapter.listConflictBackups(UUID);
    assert.ok(backups.success);
    assert.equal(backups.value!.length, 1, "one backup");
    assert.equal(backups.value![0]!.lost, "this-device");
    assert.deepEqual(backups.value![0]!.workspace, browserCopy);

    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value !== null);
    assert.deepEqual(browser.value, serverCopy, "cache holds the server copy");

    assert.ok(
      backupSpy.mock.invocationCallOrder[0]! <
        saveSpy.mock.invocationCallOrder[0]!,
      "the backup was written before the cache overwrite",
    );
  });

  it("other: a failed backup overwrites nothing — the browser copy and the stamp stay", async () => {
    const { adapter, cache, browserCopy } = await pendingConflict();
    vi.spyOn(cache, "addConflictBackup").mockResolvedValueOnce({
      success: false,
      error: { kind: "StorageQuotaExceeded", message: "x" },
    } as unknown as Awaited<ReturnType<typeof cache.addConflictBackup>>);

    const result = await adapter.useOtherDeviceCopy(UUID);
    assert.ok(!result.success, "resolve fails");
    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value !== null);
    assert.deepEqual(
      browser.value,
      browserCopy,
      "cache still holds the browser copy",
    );
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp present");
    assert.equal(stamp!.rev, 5, "stamp unchanged at rev 5");
  });

  it("a double click joins: two keep resolves share one run — one PUT, one backup", async () => {
    const { adapter, fetchImpl } = await pendingConflict();
    const { release } = parkFirstGet(fetchImpl);

    const p1 = adapter.keepThisDeviceCopy(UUID);
    const p2 = adapter.keepThisDeviceCopy(UUID);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.ok(r1.success && r2.success, "both calls succeed");
    assert.equal(putCallsOf(fetchImpl).length, 1, "exactly one PUT");
    const backups = await adapter.listConflictBackups(UUID);
    assert.ok(backups.success);
    assert.equal(backups.value!.length, 1, "exactly one backup");
  });

  it("both buttons: the second choice is refused while the first runs", async () => {
    const { adapter, cache, fetchImpl, browserCopy } = await pendingConflict();
    const { release } = parkFirstGet(fetchImpl);

    const keepP = adapter.keepThisDeviceCopy(UUID);
    const refused = await adapter.useOtherDeviceCopy(UUID);
    assert.ok(!refused.success, "the other choice is refused at once");
    assert.match(refused.error.message, /already being applied/);

    release();
    assert.ok((await keepP).success, "the first choice succeeds");
    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value !== null);
    assert.deepEqual(
      browser.value,
      browserCopy,
      "cache still holds the browser copy",
    );

    // The mirror: "other" first, "keep" refused, no PUT at all.
    const second = await pendingConflict();
    const parked = parkFirstGet(second.fetchImpl);
    const otherP = second.adapter.useOtherDeviceCopy(UUID);
    const refused2 = await second.adapter.keepThisDeviceCopy(UUID);
    assert.ok(!refused2.success, "keep is refused at once");
    assert.match(refused2.error.message, /already being applied/);
    parked.release();
    assert.ok((await otherP).success, "the other resolve succeeds");
    assert.equal(putCallsOf(second.fetchImpl).length, 0, "no PUT at all");
  });

  it("a discard during keep (PUT parked): the resolve answers discarded and undoes its own PUT", async () => {
    const { adapter, cache, fetchImpl, server } = await pendingConflict();
    const { release, arrived } = parkFirstPut(fetchImpl);

    const resolveP = adapter.keepThisDeviceCopy(UUID);
    await arrived;
    const clearP = adapter.clearWorkspace(UUID);
    release();
    const [resolveResult, clearResult] = await Promise.all([resolveP, clearP]);

    assert.ok(!resolveResult.success, "the resolve fails");
    assert.match(resolveResult.error.message, /discarded/);
    assert.ok(clearResult.success, "the discard succeeds");
    // The server HELD a copy: it is put back, not deleted.
    assert.ok(
      !allMethodsOf(fetchImpl).includes("DELETE"),
      "no DELETE was sent",
    );
    const doc = server.get(UUID);
    assert.ok(doc, "the server holds a document");
    assert.deepEqual(
      doc!.payload,
      makeWorkspace(2000),
      "the server holds the OTHER device's copy",
    );
    assert.ok(
      doc!.rev > 9,
      `the copy is back at a newer revision (${doc!.rev})`,
    );
    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 2, "the resolve's PUT and the put-back PUT");
    assert.equal(
      new Headers(puts[1]![1]!.headers).get("If-Match"),
      '"rev:10"',
      "the put-back PUT matches the uploaded revision",
    );
    const cached = await cache.loadWorkspace(UUID);
    assert.ok(cached.success && cached.value === null, "cache has no copy");

    // A following load adopts the copy that was put back; it sends no PUT.
    const putsBefore = putCallsOf(fetchImpl).length;
    const next = await adapter.loadWorkspace(UUID);
    assert.ok(next.success && next.value !== null, "load returns the copy");
    assert.deepEqual(
      next.value,
      makeWorkspace(2000),
      "the load returns the put-back copy",
    );
    assert.equal(
      putCallsOf(fetchImpl).length,
      putsBefore,
      "the load sends no PUT",
    );
  });

  it("a discard during keep with NO server copy: the upload is deleted, the server is empty", async () => {
    const { adapter, cache, fetchImpl, server } = await pendingConflict();
    // No server copy at all: the resolve's PUT is create-only.
    server.delete(UUID);
    const { release, arrived } = parkFirstPut(fetchImpl);

    const resolveP = adapter.keepThisDeviceCopy(UUID);
    await arrived;
    const clearP = adapter.clearWorkspace(UUID);
    release();
    const [resolveResult, clearResult] = await Promise.all([resolveP, clearP]);

    assert.ok(!resolveResult.success, "the resolve fails");
    assert.match(resolveResult.error.message, /discarded/);
    assert.ok(clearResult.success, "the discard succeeds");
    assert.equal(server.has(UUID), false, "the server has no document");
    assert.ok(allMethodsOf(fetchImpl).includes("DELETE"), "a DELETE was sent");
    const cached = await cache.loadWorkspace(UUID);
    assert.ok(cached.success && cached.value === null, "cache is empty");
  });

  it("a discard during keep when the put-back fails: still discarded, warned, the copy kept in backups", async () => {
    const { adapter, cache, fetchImpl, warns, server } =
      await pendingConflict();
    const realFetch = fetchImpl.getMockImplementation()!;
    let putCount = 0;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? "GET").toUpperCase() === "PUT") {
          putCount += 1;
          if (putCount === 2) return new Response("boom", { status: 500 });
        }
        return realFetch(url, init);
      },
    );
    const { release, arrived } = parkFirstPut(fetchImpl);

    const resolveP = adapter.keepThisDeviceCopy(UUID);
    await arrived;
    const clearP = adapter.clearWorkspace(UUID);
    release();
    const [resolveResult, clearResult] = await Promise.all([resolveP, clearP]);

    assert.ok(!resolveResult.success, "the resolve fails");
    assert.match(resolveResult.error.message, /discarded/);
    assert.ok(clearResult.success, "the discard succeeds");
    assert.ok(
      warns.some((w) => w.includes("could not be put back")),
      "a warning was logged",
    );
    const backups = await adapter.listConflictBackups(UUID);
    assert.ok(backups.success);
    assert.equal(backups.value!.length, 1, "one backup");
    assert.equal(backups.value![0]!.lost, "other-device");
    assert.deepEqual(
      backups.value![0]!.workspace,
      makeWorkspace(2000),
      "the other device's copy is kept in the backups",
    );
    // What the resolve uploaded (rev 10) is discarded content and is still on
    // the server: a discard marker at THAT revision makes the next load
    // delete it instead of adopting it as another device's change.
    const marker = await cache.getLiftStamp(UUID);
    assert.ok(marker, "a marker was left");
    assert.equal(marker!.discarded, true, "it is a discard marker");
    assert.equal(marker!.rev, 10, "at the uploaded revision");
    fetchImpl.mockImplementation(realFetch);
    const reloaded = await adapter.loadWorkspace(UUID);
    assert.ok(reloaded.success);
    assert.equal(reloaded.value, null, "the discarded content does not return");
    assert.equal(server.has(UUID), false, "the next load deleted the upload");
  });

  it("a discard during keep (first GET parked): no PUT at all, the other device's copy survives", async () => {
    const { adapter, cache, fetchImpl, server, serverCopy } =
      await pendingConflict();
    const { release } = parkFirstGet(fetchImpl);

    const resolveP = adapter.keepThisDeviceCopy(UUID);
    const clearP = adapter.clearWorkspace(UUID);
    release();
    const [resolveResult, clearResult] = await Promise.all([resolveP, clearP]);

    assert.ok(!resolveResult.success, "the resolve fails");
    assert.match(resolveResult.error.message, /discarded/);
    assert.ok(clearResult.success, "the discard succeeds");
    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT was sent at all");
    assert.equal(server.get(UUID)!.rev, 9, "the server copy is still rev 9");
    assert.deepEqual(
      server.get(UUID)!.payload,
      serverCopy,
      "the other device's copy survives",
    );
    const cached = await cache.loadWorkspace(UUID);
    assert.ok(cached.success && cached.value === null, "cache is empty");
  });

  it("a discard during other: the resolve answers discarded, nothing of the choice survives", async () => {
    const { adapter, cache, fetchImpl } = await pendingConflict();
    const { release } = parkFirstGet(fetchImpl);

    const resolveP = adapter.useOtherDeviceCopy(UUID);
    const clearP = adapter.clearWorkspace(UUID);
    release();
    const [resolveResult, clearResult] = await Promise.all([resolveP, clearP]);

    assert.ok(!resolveResult.success, "the resolve fails");
    assert.match(resolveResult.error.message, /discarded/);
    assert.ok(clearResult.success, "the discard succeeds");
    const cached = await cache.loadWorkspace(UUID);
    assert.ok(cached.success && cached.value === null, "cache has no copy");
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(
      stamp === null ||
        stamp.discarded ||
        !(stamp.rev === 9 && stamp.confirmed),
      "the stamp is not { rev: 9, confirmed: true }",
    );
    assert.equal(adapter.getPendingConflict(UUID), null, "no pending");
  });

  it("other: the stamp cannot be recorded — the server copy stays, the choice is paused, the reload heals", async () => {
    const { adapter, cache, browserCopy, serverCopy } = await pendingConflict();
    const spy = vi
      .spyOn(cache, "getLiftStamp")
      .mockImplementation(async () => null);

    const result = await adapter.useOtherDeviceCopy(UUID);
    assert.ok(!result.success, "resolve fails");

    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value !== null);
    assert.deepEqual(
      browser.value,
      serverCopy,
      "cache holds the SERVER copy (not put back)",
    );
    const backups = await adapter.listConflictBackups(UUID);
    assert.ok(backups.success);
    assert.equal(backups.value!.length, 1, "one backup");
    assert.deepEqual(
      backups.value![0]!.workspace,
      browserCopy,
      "backup of the browser copy",
    );
    assert.equal(adapter.getPendingConflict(UUID), null, "choice withdrawn");
    assert.equal(
      adapter.getSyncPause(UUID)?.reason,
      "choice-not-recorded",
      "paused as choice-not-recorded",
    );
    const refused = await adapter.saveWorkspace(UUID, makeWorkspace(3200));
    assert.ok(!refused.success, "save refused");
    assert.equal(refused.error.kind, "Conflict");

    spy.mockRestore();
    await adapter.loadWorkspace(UUID);
    assert.equal(adapter.getSyncPause(UUID), null, "the load clears the pause");
    const accepted = await adapter.saveWorkspace(UUID, makeWorkspace(3200));
    assert.ok(accepted.success, "a save is accepted");
  });

  it("keep: a PUT that committed but answered 500 succeeds; a PUT that did not commit fails", async () => {
    const { adapter, cache, fetchImpl } = await pendingConflict();
    const realFetch = fetchImpl.getMockImplementation()!;
    // The PUT is applied by the real implementation, then answered with a 500.
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? "GET").toUpperCase() === "PUT") {
          await realFetch(url, init);
          return new Response("boom", { status: 500 });
        }
        return realFetch(url, init);
      },
    );

    const committed = await adapter.keepThisDeviceCopy(UUID);
    assert.ok(committed.success, "resolve succeeds");
    const backups = await adapter.listConflictBackups(UUID);
    assert.ok(backups.success);
    assert.equal(backups.value!.length, 1, "one backup");
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(stamp, "stamp written");
    assert.equal(stamp!.rev, 10, "stamp at the server's new revision");
    assert.equal(stamp!.confirmed, true, "confirmed");
    assert.equal(adapter.getPendingConflict(UUID), null, "pending cleared");

    // The true failure: the PUT is NOT applied and answers 500.
    const second = await pendingConflict();
    const real2 = second.fetchImpl.getMockImplementation()!;
    second.fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? "GET").toUpperCase() === "PUT") {
          return new Response("boom", { status: 500 });
        }
        return real2(url, init);
      },
    );
    const failed = await second.adapter.keepThisDeviceCopy(UUID);
    assert.ok(!failed.success, "resolve fails");
    assert.ok(second.adapter.getPendingConflict(UUID), "pending still there");
    const stamp2 = await second.cache.getLiftStamp(UUID);
    assert.ok(stamp2, "stamp present");
    assert.equal(stamp2!.rev, 5, "stamp still at rev 5");
  });

  it("keep: the server moved again before the PUT — Conflict, the rev-9 backup kept, the rev-12 copy survives", async () => {
    const { adapter, fetchImpl, server } = await pendingConflict();
    const realFetch = fetchImpl.getMockImplementation()!;
    let injected = false;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? "GET").toUpperCase() === "GET" && !injected) {
          injected = true;
          const response = await realFetch(url, init);
          // Another device writes before the resolve's PUT.
          server.set(UUID, {
            payload: makeWorkspace(1200),
            rev: 12,
            updatedAt: 12000,
            projectId: UUID,
          });
          return response;
        }
        return realFetch(url, init);
      },
    );

    const result = await adapter.keepThisDeviceCopy(UUID);
    assert.ok(!result.success, "resolve fails");
    assert.equal(result.error.kind, "Conflict");
    const backups = await adapter.listConflictBackups(UUID);
    assert.ok(backups.success);
    assert.equal(backups.value!.length, 1, "the rev-9 backup exists");
    assert.equal(backups.value![0]!.serverRev, 9);
    assert.deepEqual(backups.value![0]!.workspace, makeWorkspace(2000));
    assert.equal(server.get(UUID)!.rev, 12, "server holds the rev-12 copy");
    assert.ok(adapter.getPendingConflict(UUID), "pending still there");
  });

  it("typing during other is not lost unseen: a save that lands before the read is the backup", async () => {
    const { adapter, cache, fetchImpl } = await pendingConflict();
    const { release } = parkFirstGet(fetchImpl);
    const resolveP = adapter.useOtherDeviceCopy(UUID);

    // The user types while the resolve's GET is parked.
    const saveResult = await adapter.saveWorkspace(UUID, makeWorkspace(4000));
    release();
    const resolveResult = await resolveP;
    assert.ok(resolveResult.success, "resolve succeeds");

    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value !== null);
    assert.deepEqual(
      browser.value,
      makeWorkspace(2000),
      "cache holds the server copy",
    );
    const backups = await adapter.listConflictBackups(UUID);
    assert.ok(backups.success);
    assert.equal(backups.value!.length, 1);
    const backupWs = backups.value![0]!.workspace;
    assert.ok(
      deepEq(backupWs, makeWorkspace(3000)) ||
        deepEq(backupWs, makeWorkspace(4000)),
      "the backup holds the 3000 or the 4000 copy",
    );
    if (deepEq(backupWs, makeWorkspace(3000))) {
      assert.ok(
        saveResult.success || saveResult.error.kind === "Conflict",
        "the 4000 save was answered without being written",
      );
    }
  });

  it("typing during other is not lost unseen: a save right after the resolve is refused, never written and lost", async () => {
    const { adapter, cache, fetchImpl } = await pendingConflict();
    const { release } = parkFirstGet(fetchImpl);
    const resolveP = adapter.useOtherDeviceCopy(UUID);
    release();
    const resolveResult = await resolveP;
    assert.ok(resolveResult.success, "resolve succeeds");

    // The user types right after the resolve settled, before any load.
    const saveResult = await adapter.saveWorkspace(UUID, makeWorkspace(4000));

    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value !== null);
    assert.deepEqual(
      browser.value,
      makeWorkspace(2000),
      "cache holds the server copy",
    );
    const backups = await adapter.listConflictBackups(UUID);
    assert.ok(backups.success);
    assert.equal(backups.value!.length, 1);
    const backupWs = backups.value![0]!.workspace;
    assert.ok(
      deepEq(backupWs, makeWorkspace(3000)) ||
        deepEq(backupWs, makeWorkspace(4000)),
      "the backup holds the 3000 or the 4000 copy",
    );
    if (deepEq(backupWs, makeWorkspace(3000))) {
      assert.ok(
        saveResult.success || saveResult.error.kind === "Conflict",
        "the 4000 save was answered without being written",
      );
    }
  });

  it("a save while the reload is still out is refused; after the load it is accepted once", async () => {
    const { adapter, cache, fetchImpl, serverCopy } = await pendingConflict();
    assert.ok((await adapter.useOtherDeviceCopy(UUID)).success);

    // Park the GET of the load that would answer the reload.
    const { release } = parkFirstGet(fetchImpl);
    const loadP = adapter.loadWorkspace(UUID);

    const refused = await adapter.saveWorkspace(UUID, makeWorkspace(4000));
    assert.ok(!refused.success, "the save is refused while the load is out");
    assert.equal(refused.error.kind, "Conflict");
    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value !== null);
    assert.deepEqual(
      browser.value,
      serverCopy,
      "the cache still holds the server copy",
    );

    release();
    const loaded = await loadP;
    assert.ok(loaded.success && loaded.value !== null);

    const accepted = await adapter.saveWorkspace(UUID, makeWorkspace(4000));
    assert.ok(accepted.success, "the same save is accepted after the load");
    await vi.advanceTimersByTimeAsync(2000);
    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 1, "exactly ONE PUT was sent");
    const body = JSON.parse(puts[0]![1]!.body as string);
    assert.deepEqual(body.payload, makeWorkspace(4000), "the 4000 payload");
    assert.equal(
      new Headers(puts[0]![1]!.headers).get("If-Match"),
      '"rev:9"',
      "the PUT carries If-Match rev:9",
    );
  });

  it("the late save: a save parked inside getLiftStamp is refused after a resolve ran", async () => {
    const { adapter, cache, fetchImpl, server } = await pendingConflict();
    // The save's FIRST getLiftStamp call parks on a gate.
    const realStamp = cache.getLiftStamp.bind(cache);
    let parked = false;
    let stampArrived!: () => void;
    const arrived = new Promise<void>((r) => {
      stampArrived = r;
    });
    let releaseStamp!: () => void;
    const gate = new Promise<void>((r) => {
      releaseStamp = r;
    });
    vi.spyOn(cache, "getLiftStamp").mockImplementation(async (id) => {
      if (!parked) {
        parked = true;
        stampArrived();
        await gate;
      }
      return realStamp(id);
    });

    // The save writes the cache and parks inside its getLiftStamp.
    const saveP = adapter.saveWorkspace(UUID, makeWorkspace(4000));
    await arrived;

    // While it is parked, the other device's copy is taken.
    assert.ok((await adapter.useOtherDeviceCopy(UUID)).success);

    releaseStamp();
    const saveResult = await saveP;
    assert.ok(!saveResult.success, "the late save answers Conflict");
    assert.equal(saveResult.error.kind, "Conflict");
    await vi.advanceTimersByTimeAsync(2000);
    assert.equal(putCallsOf(fetchImpl).length, 0, "NO PUT was sent");
    assert.equal(server.get(UUID)!.rev, 9, "the server still holds rev 9");
    assert.deepEqual(
      server.get(UUID)!.payload,
      makeWorkspace(2000),
      "the server still holds its copy",
    );
  });

  it("the late save after the reload: a save that a replacement overtook is refused even when the reload has answered", async () => {
    const { adapter, cache, fetchImpl, server } = await pendingConflict();
    const realStamp = cache.getLiftStamp.bind(cache);
    let parked = false;
    let stampArrived!: () => void;
    const arrived = new Promise<void>((r) => {
      stampArrived = r;
    });
    let releaseStamp!: () => void;
    const gate = new Promise<void>((r) => {
      releaseStamp = r;
    });
    vi.spyOn(cache, "getLiftStamp").mockImplementation(async (id) => {
      if (!parked) {
        parked = true;
        stampArrived();
        await gate;
      }
      return realStamp(id);
    });

    const saveP = adapter.saveWorkspace(UUID, makeWorkspace(4000));
    await arrived;

    // The other device's copy is taken AND the interface has reloaded: the
    // two guards are lifted again while the old save is still parked.
    assert.ok((await adapter.useOtherDeviceCopy(UUID)).success);
    const reloaded = await adapter.loadWorkspace(UUID);
    assert.ok(reloaded.success);
    assert.deepEqual(reloaded.value, makeWorkspace(2000));

    releaseStamp();
    const saveResult = await saveP;
    assert.ok(!saveResult.success, "the overtaken save is refused");
    assert.equal(saveResult.error.kind, "Conflict");
    await vi.advanceTimersByTimeAsync(2000);
    assert.equal(putCallsOf(fetchImpl).length, 0, "NO PUT was sent");
    assert.deepEqual(
      server.get(UUID)!.payload,
      makeWorkspace(2000),
      "the server still holds the copy that was taken",
    );

    // A save that begins after the reload is accepted.
    const later = await adapter.saveWorkspace(UUID, makeWorkspace(5000));
    assert.ok(later.success, "a save after the reload is accepted");
  });

  it("backups are listed for the signed-in user only", async () => {
    const { adapter } = await pendingConflict();
    assert.ok((await adapter.keepThisDeviceCopy(UUID)).success);
    const mine = await adapter.listConflictBackups(UUID);
    assert.ok(mine.success);
    assert.equal(mine.value!.length, 1, "the owner sees the backup");

    // Another account in the same browser (the same IndexedDB).
    const other = makeAdapters({ userId: "user-2" });
    const theirs = await other.adapter.listConflictBackups(UUID);
    assert.ok(theirs.success);
    assert.deepEqual(theirs.value, [], "another account sees none");
    const signedOut = makeAdapters({ userId: null });
    const none = await signedOut.adapter.listConflictBackups(UUID);
    assert.ok(none.success);
    assert.deepEqual(none.value, [], "signed out sees none");
  });

  it("a listener that throws does not end a resolve", async () => {
    const { adapter, warns, server, browserCopy } = await pendingConflict();
    adapter.subscribe(() => {
      throw new Error("boom");
    });
    const result = await adapter.keepThisDeviceCopy(UUID);
    assert.ok(result.success, "the resolve still succeeds");
    assert.deepEqual(server.get(UUID)!.payload, browserCopy);
    assert.equal(adapter.getPendingConflict(UUID), null);
    assert.ok(
      warns.some((w) => w.includes("listener threw")),
      "the throw was logged",
    );
  });

  it("the discard waits for a running resolve: the resolve's writes come first, then are cleared", async () => {
    const { adapter, cache } = await pendingConflict();
    const realBackup = cache.addConflictBackup.bind(cache);
    let parked = false;
    let backupArrived!: () => void;
    const arrived = new Promise<void>((r) => {
      backupArrived = r;
    });
    let releaseBackup!: () => void;
    const gate = new Promise<void>((r) => {
      releaseBackup = r;
    });
    vi.spyOn(cache, "addConflictBackup").mockImplementation(async (b) => {
      if (!parked) {
        parked = true;
        backupArrived();
        await gate;
      }
      return realBackup(b);
    });

    const resolveP = adapter.useOtherDeviceCopy(UUID);
    await arrived;
    const settledOrder: string[] = [];
    void resolveP.then(() => settledOrder.push("resolve"));
    const clearP = adapter.clearWorkspace(UUID);
    void clearP.then(() => settledOrder.push("discard"));
    releaseBackup();
    const [resolveResult, clearResult] = await Promise.all([resolveP, clearP]);

    assert.deepEqual(
      settledOrder,
      ["resolve", "discard"],
      "the discard waited for the resolve before it cleared",
    );
    assert.ok(!resolveResult.success, "the resolve answers discarded");
    assert.match(resolveResult.error.message, /discarded/);
    assert.ok(clearResult.success, "the discard succeeds");
    const browser = await cache.loadWorkspace(UUID);
    assert.ok(
      browser.success && browser.value === null,
      "the discard's clear came AFTER the resolve's writes",
    );
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(
      stamp === null || stamp.discarded,
      "the stamp is absent or a discard marker",
    );
  });

  it("the discard waits for a running resolve (parked at the overwrite): the clear comes after the writes", async () => {
    const { adapter, cache, server } = await pendingConflict();
    // The resolve parks inside stampVerified's first getLiftStamp: its cache
    // overwrite is already written, its stamp is not.
    const realStamp = cache.getLiftStamp.bind(cache);
    let parked = false;
    let stampArrived!: () => void;
    const arrived = new Promise<void>((r) => {
      stampArrived = r;
    });
    let releaseStamp!: () => void;
    const gate = new Promise<void>((r) => {
      releaseStamp = r;
    });
    vi.spyOn(cache, "getLiftStamp").mockImplementation(async (id) => {
      if (!parked) {
        parked = true;
        stampArrived();
        await gate;
      }
      return realStamp(id);
    });

    const resolveP = adapter.useOtherDeviceCopy(UUID);
    await arrived;
    const settledOrder: string[] = [];
    void resolveP.then(() => settledOrder.push("resolve"));
    const clearP = adapter.clearWorkspace(UUID);
    void clearP.then(() => settledOrder.push("discard"));
    // One fake tick: enough for an UNBLOCKED discard to finish its clear,
    // never enough for the bounded 10 s wait to run out.
    const discardRanFree = await Promise.race([
      clearP.then(() => true),
      vi.advanceTimersByTimeAsync(1).then(() => false),
    ]);
    assert.equal(discardRanFree, false, "the discard did not run free");
    releaseStamp();
    const [resolveResult, clearResult] = await Promise.all([resolveP, clearP]);

    assert.deepEqual(
      settledOrder,
      ["resolve", "discard"],
      "the discard waited for the resolve before it cleared",
    );
    assert.ok(clearResult.success, "the discard succeeds");
    const browser = await cache.loadWorkspace(UUID);
    assert.ok(
      browser.success && browser.value === null,
      "the discard's clear came AFTER the resolve's writes",
    );
    const stamp = await cache.getLiftStamp(UUID);
    assert.ok(
      stamp === null || stamp.discarded,
      "the stamp is absent or a discard marker",
    );
    assert.ok(server.has(UUID) === false || server.get(UUID)!.rev === 9);
  });

  it("reload required: saves are refused with Conflict until a load ran; then one PUT with If-Match rev:9", async () => {
    const { adapter, cache, fetchImpl, serverCopy } = await pendingConflict();
    assert.ok((await adapter.useOtherDeviceCopy(UUID)).success);

    const refused = await adapter.saveWorkspace(UUID, makeWorkspace(5000));
    assert.ok(!refused.success, "save refused");
    assert.equal(refused.error.kind, "Conflict");
    await vi.advanceTimersByTimeAsync(2000);
    assert.equal(putCallsOf(fetchImpl).length, 0, "no PUT after the debounce");
    const browser = await cache.loadWorkspace(UUID);
    assert.ok(browser.success && browser.value !== null);
    assert.deepEqual(
      browser.value,
      serverCopy,
      "cache still holds the server copy",
    );

    const loaded = await adapter.loadWorkspace(UUID);
    assert.ok(loaded.success && loaded.value !== null);
    assert.deepEqual(loaded.value, serverCopy, "load returns the server copy");

    const accepted = await adapter.saveWorkspace(UUID, makeWorkspace(5000));
    assert.ok(accepted.success, "the same save is accepted");
    await vi.advanceTimersByTimeAsync(2000);
    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 1, "one PUT");
    assert.equal(
      new Headers(puts[0]![1]!.headers).get("If-Match"),
      '"rev:9"',
      "the PUT carries If-Match rev:9",
    );
  });

  it("a load waits for a running resolve, then reads the resolved copy", async () => {
    const { adapter, fetchImpl } = await pendingConflict();
    const getsBefore = countGets(fetchImpl);
    const { release, arrived } = parkFirstGet(fetchImpl);
    const resolveP = adapter.keepThisDeviceCopy(UUID);
    await arrived;

    const loadP = adapter.loadWorkspace(UUID);
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(
      countGets(fetchImpl),
      getsBefore + 1,
      "no second GET while the resolve's GET is parked",
    );

    release();
    const [resolveResult, loadResult] = await Promise.all([resolveP, loadP]);
    assert.ok(resolveResult.success, "resolve succeeds");
    assert.ok(loadResult.success && loadResult.value !== null);
    assert.deepEqual(
      loadResult.value,
      makeWorkspace(3000),
      "load returns the browser copy (kept)",
    );
    assert.equal(adapter.getPendingConflict(UUID), null, "pending cleared");
    assert.equal(adapter.getSyncPause(UUID), null, "the id is not paused");

    // Not paused: a following save arms a PUT with the new revision.
    await adapter.saveWorkspace(UUID, makeWorkspace(3100));
    await vi.advanceTimersByTimeAsync(REMOTE_DEBOUNCE_MS);
    const puts = putCallsOf(fetchImpl);
    assert.equal(puts.length, 2, "the resolve's PUT and the save's PUT");
    assert.equal(
      new Headers(puts[1]![1]!.headers).get("If-Match"),
      '"rev:10"',
      "the save arms a PUT with the new revision",
    );
  });

  it("sync pause: deleted-elsewhere is visible with its reason and fires the listener", async () => {
    const { adapter, cache } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    await cache.setLiftStamp(UUID, {
      ownerId: "user-1",
      rev: 5,
      syncedUpdatedAt: 1000,
      confirmed: true,
    });
    // The server has no document: the GET answers 404.
    let fires = 0;
    adapter.subscribe(() => {
      fires += 1;
    });

    await adapter.loadWorkspace(UUID);
    assert.equal(
      adapter.getPendingConflict(UUID),
      null,
      "no pending conflict for deleted-elsewhere",
    );
    assert.equal(
      adapter.getSyncPause(UUID)?.reason,
      "deleted-elsewhere",
      "the pause is visible",
    );
    assert.ok(fires >= 1, "the subscribed listener fired");
  });

  it("sync pause: upload-failed after a failed lift; the next clean load clears it and fires the listener", async () => {
    const { adapter, cache, server, fetchImpl } = makeAdapters();
    await cache.saveWorkspace(UUID, makeWorkspace(1000));
    // No stamp; the server has no document; the lift PUT answers 500.
    const realFetch = fetchImpl.getMockImplementation()!;
    fetchImpl.mockImplementation(
      async (url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? "GET").toUpperCase() === "PUT") {
          return new Response("boom", { status: 500 });
        }
        return realFetch(url, init);
      },
    );
    let fires = 0;
    adapter.subscribe(() => {
      fires += 1;
    });

    await adapter.loadWorkspace(UUID);
    assert.equal(
      adapter.getSyncPause(UUID)?.reason,
      "upload-failed",
      "the pause is visible",
    );
    assert.equal(fires, 1, "fired when the pause was noted");

    // The server answers normally again.
    fetchImpl.mockImplementation(realFetch);
    server.set(UUID, {
      payload: makeWorkspace(1000),
      rev: 5,
      updatedAt: 1000,
      projectId: UUID,
    });
    const loaded = await adapter.loadWorkspace(UUID);
    assert.ok(loaded.success && loaded.value !== null);
    assert.deepEqual(loaded.value, makeWorkspace(1000));
    assert.equal(adapter.getSyncPause(UUID), null, "cleared");
    assert.equal(fires, 2, "fired on removal");
  });
});
