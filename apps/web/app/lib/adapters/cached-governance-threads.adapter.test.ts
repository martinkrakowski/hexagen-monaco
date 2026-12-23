import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GovernanceEntry } from "@hexagen/local-llm";
import type { LoggerPort, Result } from "@hexagen/shared";
import { CachedGovernanceThreadsAdapter } from "./cached-governance-threads.adapter";
import * as ownerDocuments from "./http-owner-document.adapter";
import { HttpOwnerDocumentAdapter } from "./http-owner-document.adapter";
import { FakeOwnerDocumentsServer } from "../../../test-support/fake-owner-documents-server";
import {
  FakeGovernanceStamps,
  FakeThreadCache,
} from "../../../test-support/fake-governance-storage";
import { projectIdOfThread } from "./governance-thread-document";

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const KEY = `${P1}-step:contexts:q:why`;
const done = { success: true as const, value: undefined };

const entry = (id: string, answer = `answer ${id}`): GovernanceEntry => ({
  id,
  questionLabel: `question ${id}`,
  answer,
});

class GovernanceServer extends FakeOwnerDocumentsServer {
  override put(user: string, id: string, payload: unknown, projectId = P1) {
    return super.put(user, id, payload, projectId);
  }
  thread(user: string, key: string): GovernanceEntry[] | undefined {
    const doc = this.docs.get(`${user}/${key}`);
    return (doc?.payload as { entries: GovernanceEntry[] } | undefined)
      ?.entries;
  }
}

const logger = {
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  errorWithException: vi.fn(),
} as unknown as LoggerPort;

const payloadOf = (key: string, entries: GovernanceEntry[]) => ({
  schemaVersion: 1,
  contextKey: key,
  entries,
});

let cache: FakeThreadCache;
let stamps: FakeGovernanceStamps;
let server: GovernanceServer;
let user: string | null;
let tenant: string | null;

/** One open page over the same browser storage. */
const openPage = (timeoutMs = 1_000) =>
  new CachedGovernanceThreadsAdapter(
    cache,
    stamps,
    new HttpOwnerDocumentAdapter(
      "governance",
      (input, init) => server.fetch(input, init),
      timeoutMs,
      true,
    ),
    logger,
    () => tenant,
    async () => user,
    timeoutMs,
  );

async function valueOf<T>(result: Promise<Result<T>>): Promise<T> {
  const settled = await result;
  if (!settled.success) throw settled.error;
  return settled.value;
}

/** Holds the next request of this kind, or its answer, until `release`. */
function holdNext(method: string, part: "request" | "answer" = "request") {
  let release = () => {};
  let arrived = () => {};
  const waiting = new Promise<void>((resolve) => (arrived = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const direct = server.fetch;
  server.fetch = async (input, init) => {
    if ((init?.method ?? "GET") !== method) return direct(input, init);
    server.fetch = direct;
    const early = part === "answer" ? await direct(input, init) : null;
    arrived();
    await released;
    return early ?? direct(input, init);
  };
  return { waiting, release };
}

/** A load runs after everything queued for the project before it. */
const settle = (page: CachedGovernanceThreadsAdapter, projectId = P1) =>
  page.loadGovernanceThread(`${projectId}-settle`);

beforeEach(() => {
  cache = new FakeThreadCache();
  stamps = new FakeGovernanceStamps();
  server = new GovernanceServer("governance");
  user = "alice";
  tenant = null;
});

describe("CachedGovernanceThreadsAdapter: load", () => {
  it("shows the server's thread and keeps it in the browser, readable offline", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));

    expect(await valueOf(openPage().loadGovernanceThread(KEY))).toEqual([
      entry("a"),
    ]);

    server.before = () => {
      throw new Error("offline");
    };
    expect(await valueOf(openPage().loadGovernanceThread(KEY))).toEqual([
      entry("a"),
    ]);
  });

  it("takes the server's thread over a synced browser copy", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    await openPage().loadGovernanceThread(KEY);
    server.put("alice", KEY, payloadOf(KEY, [entry("a", "newer"), entry("b")]));

    expect(await valueOf(openPage().loadGovernanceThread(KEY))).toEqual([
      entry("a", "newer"),
      entry("b"),
    ]);
    expect(server.count("PUT")).toBe(0);
  });

  it("does not upload a thread that is only in the browser when it is opened", async () => {
    cache.threads.set(KEY, [entry("a")]);
    const page = openPage();

    const shown = await valueOf(page.loadGovernanceThread(KEY));
    // The view stores what it has just loaded.
    await page.saveGovernanceThread(KEY, shown);
    await settle(page);

    expect(shown).toEqual([entry("a")]);
    expect(server.count("PUT")).toBe(0);
    expect(cache.threads.get(KEY)).toEqual([entry("a")]);
  });

  it("answers with the browser copy when the server does not answer in time", async () => {
    cache.threads.set(KEY, [entry("a")]);
    server.before = () => new Promise<void>(() => {});

    expect(await valueOf(openPage(20).loadGovernanceThread(KEY))).toEqual([
      entry("a"),
    ]);
  });

  it("answers with the browser copy when the session does not answer in time", async () => {
    cache.threads.set(KEY, [entry("a")]);
    const page = new CachedGovernanceThreadsAdapter(
      cache,
      stamps,
      new HttpOwnerDocumentAdapter("governance", server.fetch as typeof fetch),
      logger,
      () => null,
      () => new Promise<string | null>(() => {}),
      20,
    );

    expect(await valueOf(page.loadGovernanceThread(KEY))).toEqual([entry("a")]);
    expect(server.calls).toEqual([]);
  });

  it("keeps the browser copy when the server no longer has the thread", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    await openPage().loadGovernanceThread(KEY);
    server.docs.clear();

    const page = openPage();
    expect(await valueOf(page.loadGovernanceThread(KEY))).toEqual([entry("a")]);
    await settle(page);
    expect(server.count("PUT")).toBe(0);
    expect(cache.threads.get(KEY)).toEqual([entry("a")]);
  });

  it.each([
    ["no object", "text"],
    ["another version", { ...payloadOf(KEY, []), schemaVersion: 2 }],
    ["another thread", payloadOf(`${P1}-other`, [entry("x")])],
    ["an entry without an answer", payloadOf(KEY, [{ id: "x" } as never])],
  ])(
    "keeps both copies when the server payload is %s",
    async (_name, payload) => {
      cache.threads.set(KEY, [entry("a")]);
      server.put("alice", KEY, payload);
      const page = openPage();

      expect(await valueOf(page.loadGovernanceThread(KEY))).toEqual([
        entry("a"),
      ]);
      await page.saveGovernanceThread(KEY, [entry("a"), entry("b")]);
      await settle(page);

      expect(server.docs.get(`alice/${KEY}`)?.payload).toEqual(payload);
      expect(cache.threads.get(KEY)).toEqual([entry("a"), entry("b")]);
      expect(page.isKeptOnThisDeviceOnly(KEY)).toBe(true);
    },
  );
});

describe("CachedGovernanceThreadsAdapter: save", () => {
  it("creates the document with its project, then saves with the revision", async () => {
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    await page.saveGovernanceThread(KEY, [entry("a")]);
    await settle(page);
    await page.saveGovernanceThread(KEY, [entry("a"), entry("b")]);
    await settle(page);

    const puts = server.calls.filter((call) => call.method === "PUT");
    expect(puts.map((call) => call.headers.get("If-None-Match"))).toEqual([
      "*",
      null,
    ]);
    expect(puts.map((call) => call.headers.get("If-Match"))).toEqual([
      null,
      '"rev:1"',
    ]);
    expect(server.docs.get(`alice/${KEY}`)).toEqual({
      payload: payloadOf(KEY, [entry("a"), entry("b")]),
      rev: 2,
      projectId: P1,
    });
  });

  it("sends a browser-only thread as a whole once it is continued", async () => {
    cache.threads.set(KEY, [entry("a"), entry("b")]);
    const page = openPage();
    const shown = await valueOf(page.loadGovernanceThread(KEY));
    await page.saveGovernanceThread(KEY, [...shown, entry("c")]);
    await settle(page);

    expect(server.thread("alice", KEY)).toEqual([
      entry("a"),
      entry("b"),
      entry("c"),
    ]);
  });

  it("is in the browser before the server has answered", async () => {
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    server.before = () => new Promise<void>(() => {});

    expect(await page.saveGovernanceThread(KEY, [entry("a")])).toEqual(done);
    expect(cache.threads.get(KEY)).toEqual([entry("a")]);
  });

  it("sends an entry that was added while the one before was being sent", async () => {
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    const put = holdNext("PUT");
    await page.saveGovernanceThread(KEY, [entry("a")]);
    await put.waiting;
    await page.saveGovernanceThread(KEY, [entry("a"), entry("b")]);
    put.release();
    await settle(page);

    expect(server.thread("alice", KEY)).toEqual([entry("a"), entry("b")]);
    expect(server.count("PUT")).toBe(2);
    expect(stamps.stamps.get(KEY)?.unsent).toEqual([]);
  });

  it("reports a failed browser write and sends nothing", async () => {
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    cache.failSave = true;

    const result = await page.saveGovernanceThread(KEY, [entry("a")]);
    await settle(page);

    expect(result.success).toBe(false);
    expect(server.count("PUT")).toBe(0);
  });

  it("sends at the next load what could not be sent", async () => {
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    server.before = (method) =>
      method === "PUT" ? new Response(null, { status: 503 }) : undefined;
    await page.saveGovernanceThread(KEY, [entry("a")]);
    await settle(page);
    expect(server.docs.size).toBe(0);

    server.before = () => {};
    const next = openPage();
    expect(await valueOf(next.loadGovernanceThread(KEY))).toEqual([entry("a")]);
    await settle(next);
    expect(server.thread("alice", KEY)).toEqual([entry("a")]);
  });

  it("does not send a thread over the payload limit, and keeps it in the browser", async () => {
    const big = entry("a", "x".repeat(2_000_000));
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    await page.saveGovernanceThread(KEY, [big]);
    await settle(page);

    expect(server.count("PUT")).toBe(0);
    expect(cache.threads.get(KEY)).toEqual([big]);
  });
});

describe("CachedGovernanceThreadsAdapter: browser only", () => {
  it.each([
    ["signed out", () => void (user = null)],
    ["in an organization", () => void (tenant = "org-1")],
  ])("sends nothing when %s", async (_name, arrange) => {
    arrange();
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    await page.saveGovernanceThread(KEY, [entry("a")]);
    expect(await valueOf(page.loadGovernanceThread(KEY))).toEqual([entry("a")]);
    await page.purgeProjectData(P1);

    expect(server.calls).toEqual([]);
    expect(cache.threads.size).toBe(0);
  });

  it("falls back to the browser copy on a 401", async () => {
    cache.threads.set(KEY, [entry("a")]);
    server.before = () => new Response(null, { status: 401 });
    const page = openPage();

    expect(await valueOf(page.loadGovernanceThread(KEY))).toEqual([entry("a")]);
    expect(
      await page.saveGovernanceThread(KEY, [entry("a"), entry("b")]),
    ).toEqual(done);
    await settle(page);
    expect(cache.threads.get(KEY)).toEqual([entry("a"), entry("b")]);
  });

  it.each([
    ["a load", "GET"],
    ["a save", "PUT"],
  ])("forgets the cached session after a 401 on %s", async (_name, method) => {
    const page = openPage();
    await settle(page);
    const reset = vi.spyOn(ownerDocuments, "resetCachedUserId");
    server.before = (called) =>
      called === method ? new Response(null, { status: 401 }) : undefined;
    await page.saveGovernanceThread(KEY, [entry("a")]);
    await page.loadGovernanceThread(KEY);

    expect(reset).toHaveBeenCalled();
    reset.mockRestore();
  });

  it.each([
    "unsaved-step:contexts:q:why",
    "step:contexts:q:why",
    "violation:v-1:q:why",
    P1,
    `${P1}-`,
    `${P1}x-step:contexts:q:why`,
  ])("never sends the key %s on load, save or clear", async (key) => {
    const page = openPage();
    await page.saveGovernanceThread(key, [entry("a")]);
    expect(await valueOf(page.loadGovernanceThread(key))).toEqual([entry("a")]);
    await page.clearGovernanceThread(key);

    expect(cache.threads.has(key)).toBe(false);
    expect(server.calls).toEqual([]);
    expect(stamps.stamps.size).toBe(0);
  });

  it("hands chat history to the browser adapter and to nothing else", async () => {
    const page = openPage();
    await page.loadChatHistory();
    await page.saveChatHistory([]);
    await page.clearChatHistory();

    expect(cache.history).toEqual(["load", [], "clear"]);
    expect(server.calls).toEqual([]);
  });
});

describe("CachedGovernanceThreadsAdapter: two devices", () => {
  it("adds its entries to the newer server thread after a 409 and sends once more", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    const page = openPage();
    const shown = await valueOf(page.loadGovernanceThread(KEY));
    server.put("alice", KEY, payloadOf(KEY, [entry("a"), entry("other")]));

    await page.saveGovernanceThread(KEY, [...shown, entry("mine")]);
    await settle(page);

    const both = [entry("a"), entry("other"), entry("mine")];
    expect(server.thread("alice", KEY)).toEqual(both);
    expect(cache.threads.get(KEY)).toEqual(both);
    expect(server.count("PUT")).toBe(2);
    expect(page.isKeptOnThisDeviceOnly(KEY)).toBe(false);
  });

  it("does not undo the other device's entries when the view saves its older thread again", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    const page = openPage();
    const shown = await valueOf(page.loadGovernanceThread(KEY));
    server.put(
      "alice",
      KEY,
      payloadOf(KEY, [entry("a", "regenerated"), entry("other")]),
    );
    await page.saveGovernanceThread(KEY, [...shown, entry("m1")]);
    await settle(page);
    await page.saveGovernanceThread(KEY, [...shown, entry("m1"), entry("m2")]);
    await settle(page);

    expect(server.thread("alice", KEY)).toEqual([
      entry("a", "regenerated"),
      entry("other"),
      entry("m1"),
      entry("m2"),
    ]);
  });

  it("keeps both answers when the same entry was changed on both devices", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    server.put("alice", KEY, payloadOf(KEY, [entry("a", "theirs")]));

    await page.saveGovernanceThread(KEY, [entry("a", "mine")]);
    await settle(page);

    expect(server.thread("alice", KEY)).toEqual([
      entry("a", "theirs"),
      { ...entry("a", "mine"), id: "a~2" },
    ]);
  });

  it("stops after a second conflict, keeps the thread in the browser and says so", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    const page = openPage();
    const shown = await valueOf(page.loadGovernanceThread(KEY));
    const listener = vi.fn();
    page.subscribe(listener);
    let others = 0;
    server.before = (method) => {
      if (method !== "PUT") return;
      others += 1;
      server.put("alice", KEY, payloadOf(KEY, [entry(`other${others}`)]));
    };

    await page.saveGovernanceThread(KEY, [...shown, entry("mine")]);
    await settle(page);

    expect(server.count("PUT")).toBe(2);
    expect(cache.threads.get(KEY)).toContainEqual(entry("mine"));
    expect(page.isKeptOnThisDeviceOnly(KEY)).toBe(true);
    expect(listener).toHaveBeenCalled();

    // The next load brings the two together and lifts the message.
    server.before = () => {};
    await page.loadGovernanceThread(KEY);
    await settle(page);
    expect(server.thread("alice", KEY)).toContainEqual(entry("mine"));
    expect(server.thread("alice", KEY)).toContainEqual(entry("other2"));
    expect(page.isKeptOnThisDeviceOnly(KEY)).toBe(false);
  });

  it("creates the document again when it was deleted before the save", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    const page = openPage();
    const shown = await valueOf(page.loadGovernanceThread(KEY));
    server.docs.clear();

    await page.saveGovernanceThread(KEY, [...shown, entry("b")]);
    await settle(page);

    expect(server.thread("alice", KEY)).toEqual([entry("a"), entry("b")]);
  });

  it("recognizes its own write whose answer was lost", async () => {
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    server.before = (method) => {
      if (method !== "PUT") return;
      server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
      return new Response(null, { status: 502 });
    };
    await page.saveGovernanceThread(KEY, [entry("a")]);
    await settle(page);

    server.before = () => {};
    const next = openPage();
    expect(await valueOf(next.loadGovernanceThread(KEY))).toEqual([entry("a")]);
    await settle(next);
    expect(server.count("PUT")).toBe(1);
    expect(stamps.stamps.get(KEY)?.unsent).toEqual([]);
  });

  it("keeps the answer of a browser-only thread that differs under the same id", async () => {
    cache.threads.set(KEY, [entry("a", "mine")]);
    server.put("alice", KEY, payloadOf(KEY, [entry("a", "theirs")]));

    expect(await valueOf(openPage().loadGovernanceThread(KEY))).toEqual([
      entry("a", "theirs"),
      { ...entry("a", "mine"), id: "a~2" },
    ]);
  });

  it("merges a browser-only thread into one the server already has", async () => {
    cache.threads.set(KEY, [entry("mine")]);
    server.put("alice", KEY, payloadOf(KEY, [entry("theirs")]));
    const page = openPage();

    const both = [entry("theirs"), entry("mine")];
    expect(await valueOf(page.loadGovernanceThread(KEY))).toEqual(both);
    await settle(page);
    expect(server.thread("alice", KEY)).toEqual(both);
  });
});

describe("CachedGovernanceThreadsAdapter: another user signs in", () => {
  it("removes the synced threads of the first user from the browser, not from the server", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    await openPage().loadGovernanceThread(KEY);
    user = "bob";

    expect(
      await valueOf(openPage().loadGovernanceThread(`${P2}-step:x:q:y`)),
    ).toEqual([]);

    expect(cache.threads.has(KEY)).toBe(false);
    expect(stamps.stamps.has(KEY)).toBe(false);
    expect(server.thread("alice", KEY)).toEqual([entry("a")]);
  });

  it("keeps the first user's unsent entries, shows them to nobody else and sends them later", async () => {
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    server.before = (method) =>
      method === "PUT" ? new Response(null, { status: 503 }) : undefined;
    await page.saveGovernanceThread(KEY, [entry("a")]);
    await settle(page);
    server.before = () => {};

    user = "bob";
    const bobs = openPage();
    expect(await valueOf(bobs.loadGovernanceThread(KEY))).toEqual([]);
    expect((await bobs.saveGovernanceThread(KEY, [entry("b")])).success).toBe(
      false,
    );
    await settle(bobs);
    expect(cache.threads.get(KEY)).toEqual([entry("a")]);
    expect(server.docs.size).toBe(0);

    user = "alice";
    const again = openPage();
    expect(await valueOf(again.loadGovernanceThread(KEY))).toEqual([
      entry("a"),
    ]);
    await settle(again);
    expect(server.thread("alice", KEY)).toEqual([entry("a")]);
  });

  it("leaves threads that were never on the server readable", async () => {
    cache.threads.set(KEY, [entry("a")]);
    await openPage().loadGovernanceThread(KEY);
    user = "bob";

    expect(await valueOf(openPage().loadGovernanceThread(KEY))).toEqual([
      entry("a"),
    ]);
  });
});

describe("CachedGovernanceThreadsAdapter: discard", () => {
  const OTHER = `${P1}-step:b:q:c`;
  const NEIGHBOUR = `${P2}-step:b:q:c`;

  it("deletes the project's threads in the browser and on the server, and no other project's", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    server.put("alice", OTHER, payloadOf(OTHER, [entry("never opened here")]));
    server.put("alice", NEIGHBOUR, payloadOf(NEIGHBOUR, [entry("n")]), P2);
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    await page.loadGovernanceThread(NEIGHBOUR);

    expect(await page.purgeProjectData(P1)).toEqual(done);

    expect([...server.docs.keys()]).toEqual([`alice/${NEIGHBOUR}`]);
    expect([...cache.threads.keys()]).toEqual([NEIGHBOUR]);
    expect([...stamps.stamps.keys()]).toEqual([NEIGHBOUR]);
    const deletes = server.calls.filter((call) => call.method === "DELETE");
    expect(deletes.map((call) => call.headers.get("If-Match"))).toEqual([
      '"rev:1"',
      '"rev:2"',
    ]);
  });

  it("reports a discard the server did not take and finishes it at the next load", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    server.before = () => new Response(null, { status: 503 });

    expect((await page.purgeProjectData(P1)).success).toBe(false);
    expect(cache.threads.size).toBe(0);
    expect(server.docs.size).toBe(1);

    server.before = () => {};
    const next = openPage();
    expect(await valueOf(next.loadGovernanceThread(KEY))).toEqual([]);
    await settle(next);
    expect(server.docs.size).toBe(0);
    expect(stamps.stamps.size).toBe(0);
  });

  it("does not report a discard as complete while signed out with a copy on the server", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    await openPage().loadGovernanceThread(KEY);
    user = null;

    expect((await openPage().purgeProjectData(P1)).success).toBe(false);
    expect(cache.threads.size).toBe(0);
  });

  it("deletes what a save still under way puts on the server", async () => {
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    const put = holdNext("PUT");
    await page.saveGovernanceThread(KEY, [entry("a")]);
    await put.waiting;
    const purged = page.purgeProjectData(P1);
    put.release();

    expect(await purged).toEqual(done);
    expect(server.docs.size).toBe(0);
    expect(cache.threads.size).toBe(0);
    expect(stamps.stamps.size).toBe(0);
  });

  it("answers a load that it overtook with nothing and stores nothing", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    const page = openPage();
    const get = holdNext("GET");
    const loaded = page.loadGovernanceThread(KEY);
    await get.waiting;
    const purged = page.purgeProjectData(P1);
    get.release();

    expect(await valueOf(loaded)).toEqual([]);
    await purged;
    expect(cache.threads.size).toBe(0);
    expect(server.docs.size).toBe(0);
  });

  it("removes one thread in both places", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    server.put("alice", OTHER, payloadOf(OTHER, [entry("b")]));
    const page = openPage();
    await page.loadGovernanceThread(KEY);

    expect(await page.clearGovernanceThread(KEY)).toEqual(done);

    expect([...server.docs.keys()]).toEqual([`alice/${OTHER}`]);
    expect(cache.threads.has(KEY)).toBe(false);
    expect(stamps.stamps.has(KEY)).toBe(false);
  });

  it("removes one thread also from a first save still under way", async () => {
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    const put = holdNext("PUT");
    await page.saveGovernanceThread(KEY, [entry("a")]);
    await put.waiting;
    const cleared = page.clearGovernanceThread(KEY);
    put.release();

    expect(await cleared).toEqual(done);
    expect(server.docs.size).toBe(0);
    expect(stamps.stamps.size).toBe(0);
  });

  it("removes one thread that it never loaded, also when its first load is still under way", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    const page = openPage();
    const get = holdNext("GET");
    const loaded = page.loadGovernanceThread(KEY);
    await get.waiting;
    const cleared = page.clearGovernanceThread(KEY);
    get.release();

    expect(await valueOf(loaded)).toEqual([]);
    expect(await cleared).toEqual(done);
    expect(server.docs.size).toBe(0);
  });

  it.each([
    ["load", "GET", "answer"],
    ["first save", "PUT", "request"],
  ] as const)(
    "holds against a %s under way in another tab",
    async (_name, method, part) => {
      const tab = openPage();
      await tab.loadGovernanceThread(KEY);
      if (method === "GET") {
        await tab.saveGovernanceThread(KEY, [entry("a")]);
        await settle(tab);
      }
      const request = holdNext(method, part);
      if (method === "GET") void tab.loadGovernanceThread(KEY);
      else await tab.saveGovernanceThread(KEY, [entry("a")]);
      await request.waiting;
      expect(await openPage().purgeProjectData(P1)).toEqual(done);
      request.release();
      await settle(tab);
      await settle(tab);

      expect(server.docs.size).toBe(0);
      expect(cache.threads.size).toBe(0);
      expect(stamps.stamps.size).toBe(0);
    },
  );

  it("does not bring a removed thread back through a conflict still being settled", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    const page = openPage();
    const shown = await valueOf(page.loadGovernanceThread(KEY));
    server.put("alice", KEY, payloadOf(KEY, [entry("a"), entry("other")]));
    const get = holdNext("GET");
    await page.saveGovernanceThread(KEY, [...shown, entry("mine")]);
    await get.waiting;
    const cleared = page.clearGovernanceThread(KEY);
    get.release();
    await cleared;

    expect(cache.threads.has(KEY)).toBe(false);
    expect(server.thread("alice", KEY)).toEqual([entry("a"), entry("other")]);
  });

  it("leaves a thread that another device continued since", async () => {
    server.put("alice", KEY, payloadOf(KEY, [entry("a")]));
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    server.put("alice", KEY, payloadOf(KEY, [entry("a"), entry("b")]));

    await page.clearGovernanceThread(KEY);

    expect(server.thread("alice", KEY)).toEqual([entry("a"), entry("b")]);
    expect(await valueOf(page.loadGovernanceThread(KEY))).toEqual([
      entry("a"),
      entry("b"),
    ]);
  });
});

describe("CachedGovernanceThreadsAdapter: document ids", () => {
  it("sends a key that does not fit the id pattern under a hash, and finds it again", async () => {
    const key = `${P1}-violation:src/a b.ts → c:q:why`;
    const page = openPage();
    await page.loadGovernanceThread(key);
    await page.saveGovernanceThread(key, [entry("a")]);
    await settle(page);

    const [stored] = [...server.docs.keys()];
    expect(stored).toMatch(new RegExp(`^alice/${P1}-sha256:[0-9a-f]{64}$`));

    cache = new FakeThreadCache();
    stamps = new FakeGovernanceStamps();
    expect(await valueOf(openPage().loadGovernanceThread(key))).toEqual([
      entry("a"),
    ]);
    expect(projectIdOfThread(key)).toBe(P1);
  });
});
