import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GovernanceEntry } from "@hexagen/local-llm";
import type { LoggerPort, Result } from "@hexagen/shared";
import { ownerCheckedGovernanceThreads } from "./owner-checked-governance-threads";
import {
  HttpOwnerDocumentAdapter,
  resetCachedUserId,
} from "./http-owner-document.adapter";
import { FakeOwnerDocumentsServer } from "../../../test-support/fake-owner-documents-server";
import {
  FakeGovernanceStamps,
  FakeThreadCache,
} from "../../../test-support/fake-governance-storage";

const idb = vi.hoisted(() => ({ store: new Map<string, unknown>() }));
vi.mock("idb-keyval", () => ({
  get: async (key: string) => idb.store.get(key),
  set: async (key: string, value: unknown) => void idb.store.set(key, value),
  del: async (key: string) => void idb.store.delete(key),
  keys: async () => [...idb.store.keys()],
}));

const PROJECT = "11111111-1111-4111-8111-111111111111";
const KEY = `${PROJECT}-step:contexts:q:why`;

const entry = (id: string): GovernanceEntry => ({
  id,
  questionLabel: `question ${id}`,
  answer: `answer ${id}`,
});
const payload = (entries: GovernanceEntry[]) => ({
  schemaVersion: 1,
  contextKey: KEY,
  entries,
});

const logger = {
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  errorWithException: vi.fn(),
} as unknown as LoggerPort;

let cache: FakeThreadCache;
let stamps: FakeGovernanceStamps;
let server: FakeOwnerDocumentsServer;
let user: string | null;
let tenant: string | null;
let firstOwner: string | null;

const openPage = () =>
  ownerCheckedGovernanceThreads({
    browser: cache,
    fallbackOwner: async () => firstOwner,
    stamps,
    documents: new HttpOwnerDocumentAdapter(
      "governance",
      (input, init) => server.fetch(input, init),
      1_000,
      true,
    ),
    logger,
    tenantIdSource: () => tenant,
    userIdSource: async () => user,
  });

async function valueOf<T>(result: Promise<Result<T>>): Promise<T> {
  const settled = await result;
  if (!settled.success) throw settled.error;
  return settled.value;
}

/** A load runs after everything queued for the project before it. */
const settle = (page: ReturnType<typeof openPage>) =>
  page.loadGovernanceThread(`${PROJECT}-settle`);

/** The server takes the next write, but its answer never arrives. */
function loseNextWriteAnswer() {
  const direct = server.fetch;
  server.fetch = async (input, init) => {
    if (init?.method !== "PUT") return direct(input, init);
    server.fetch = direct;
    await direct(input, init);
    throw new Error("connection lost");
  };
}

const refuseDeletes = () => {
  server.before = (method) =>
    method === "DELETE" ? new Response(null, { status: 503 }) : undefined;
};

beforeEach(() => {
  idb.store.clear();
  cache = new FakeThreadCache();
  stamps = new FakeGovernanceStamps();
  server = new FakeOwnerDocumentsServer("governance");
  user = "alice";
  tenant = null;
  firstOwner = null;
});

describe("governance threads: each sign-in sees its own", () => {
  it("shows no copy of another user when the sync record cannot be read", async () => {
    server.put("alice", KEY, payload([entry("a")]), PROJECT);
    await openPage().loadGovernanceThread(KEY);
    user = "bob";
    stamps.readAll = async () => {
      throw new Error("unreadable");
    };

    expect(await valueOf(openPage().loadGovernanceThread(KEY))).toEqual([]);
  });

  it("removes the first user's synced copy and shows the second user theirs", async () => {
    server.put("alice", KEY, payload([entry("a")]), PROJECT);
    await openPage().loadGovernanceThread(KEY);
    user = "bob";
    server.put("bob", KEY, payload([entry("b")]), PROJECT);

    expect(await valueOf(openPage().loadGovernanceThread(KEY))).toEqual([
      entry("b"),
    ]);
    expect(cache.threads.get(KEY)).toEqual([entry("b")]);
  });

  it("neither shows nor sends a browser-only thread of another user", async () => {
    server.before = () => new Response(null, { status: 503 });
    tenant = "org";
    await openPage().saveGovernanceThread(KEY, [entry("a")]);
    server.before = () => {};
    tenant = null;
    user = "bob";
    const page = openPage();

    expect(await valueOf(page.loadGovernanceThread(KEY))).toEqual([]);
    expect((await page.saveGovernanceThread(KEY, [entry("b")])).success).toBe(
      false,
    );
    await settle(page);
    expect(server.docs.size).toBe(0);
  });

  it("refuses a clear by another user and leaves the owner's server copy", async () => {
    server.put("alice", KEY, payload([entry("a")]), PROJECT);
    const first = openPage();
    await first.loadGovernanceThread(KEY);
    server.before = () => new Response(null, { status: 503 });
    await first.saveGovernanceThread(KEY, [entry("a"), entry("unsent")]);
    await settle(first);
    server.before = () => {};
    user = "bob";

    expect((await openPage().clearGovernanceThread(KEY)).success).toBe(false);
    expect(stamps.stamps.get(KEY)?.discarded).toBeUndefined();
    expect(server.docs.size).toBe(1);
  });
});

describe("governance threads: a discard and a lost session", () => {
  const offline = () => new Response(null, { status: 503 });

  it("leaves another user's threads and server copy when the project is discarded", async () => {
    server.put("alice", KEY, payload([entry("a")]), PROJECT);
    const first = openPage();
    await first.loadGovernanceThread(KEY);
    server.before = offline;
    await first.saveGovernanceThread(KEY, [entry("a"), entry("unsent")]);
    await settle(first);
    server.before = () => {};
    user = "bob";

    expect((await openPage().purgeProjectData(PROJECT)).success).toBe(true);
    expect(cache.threads.get(KEY)).toEqual([entry("a"), entry("unsent")]);
    user = "alice";
    const back = openPage();
    expect(await valueOf(back.loadGovernanceThread(KEY))).toEqual([
      entry("a"),
      entry("unsent"),
    ]);
    await settle(back);
    expect(server.count("DELETE")).toBe(0);
  });

  it("leaves another user's browser-only thread when the project is discarded", async () => {
    tenant = "org";
    await openPage().saveGovernanceThread(KEY, [entry("a")]);
    user = "bob";

    await openPage().purgeProjectData(PROJECT);
    expect(cache.threads.get(KEY)).toEqual([entry("a")]);
  });

  it("keeps an entry added after the session ended", async () => {
    server.put("alice", KEY, payload([entry("a")]), PROJECT);
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    user = null;

    const saved = await page.saveGovernanceThread(KEY, [
      entry("a"),
      entry("late"),
    ]);
    expect(saved.success).toBe(true);
    expect(cache.threads.get(KEY)).toEqual([entry("a"), entry("late")]);
  });

  it("leaves a thread another device created after a discard that did not finish", async () => {
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    server.before = offline;
    await page.saveGovernanceThread(KEY, [entry("a")]);
    await settle(page);
    expect((await page.purgeProjectData(PROJECT)).success).toBe(false);
    server.before = () => {};
    server.put("alice", KEY, payload([entry("elsewhere")]), PROJECT);

    const next = openPage();
    expect(await valueOf(next.loadGovernanceThread(KEY))).toEqual([
      entry("elsewhere"),
    ]);
    await settle(next);
    expect(server.docs.size).toBe(1);
  });
});

describe("governance threads: a sign-in in another tab", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetCachedUserId();
  });

  it("leaves the first user's copies when the second discards in an idle tab", async () => {
    resetCachedUserId();
    vi.stubGlobal("fetch", async () => Response.json({ user: { sub: user } }));
    server.put("alice", KEY, payload([entry("a")]), PROJECT);
    // No session source given: the page asks as the application does.
    const idle = ownerCheckedGovernanceThreads({
      browser: cache,
      fallbackOwner: async () => null,
      stamps,
      documents: new HttpOwnerDocumentAdapter(
        "governance",
        (input, init) => server.fetch(input, init),
        1_000,
        true,
      ),
      logger,
      tenantIdSource: () => null,
    });
    await idle.loadGovernanceThread(KEY);
    server.before = () => new Response(null, { status: 503 });
    await idle.saveGovernanceThread(KEY, [entry("a"), entry("unsent")]);
    await settle(idle);
    server.before = () => {};
    user = "bob";

    await idle.purgeProjectData(PROJECT);

    expect(cache.threads.get(KEY)).toEqual([entry("a"), entry("unsent")]);
    expect(stamps.stamps.get(KEY)?.discarded).toBeUndefined();
  });

  it("keeps a thread with no owner record that counts as the first owner's", async () => {
    idb.store.set(`hexagen:governance:${KEY}`, [entry("old")]);
    cache.threads.set(KEY, [entry("old")]);
    firstOwner = "alice";
    user = "bob";

    await openPage().purgeProjectData(PROJECT);
    expect(cache.threads.get(KEY)).toEqual([entry("old")]);
  });
});

describe("governance threads: removal", () => {
  it("deletes a thread whose first write was never confirmed", async () => {
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    loseNextWriteAnswer();
    await page.saveGovernanceThread(KEY, [entry("a")]);
    await settle(page);
    expect(server.docs.size).toBe(1);

    expect((await page.clearGovernanceThread(KEY)).success).toBe(true);
    expect(server.docs.size).toBe(0);
    expect(stamps.stamps.size).toBe(0);
    expect(await valueOf(openPage().loadGovernanceThread(KEY))).toEqual([]);
  });

  it("finishes an unconfirmed removal at the next load", async () => {
    const page = openPage();
    await page.loadGovernanceThread(KEY);
    loseNextWriteAnswer();
    await page.saveGovernanceThread(KEY, [entry("a")]);
    await settle(page);
    server.before = () => new Response(null, { status: 503 });

    expect((await page.clearGovernanceThread(KEY)).success).toBe(false);
    server.before = () => {};
    const next = openPage();
    expect(await valueOf(next.loadGovernanceThread(KEY))).toEqual([]);
    await settle(next);
    expect(server.docs.size).toBe(0);
  });

  it.each([
    ["the thread was loaded here", true],
    ["the thread was never loaded here", false],
  ])("reports a refused server delete when %s", async (_name, loaded) => {
    server.put("alice", KEY, payload([entry("a")]), PROJECT);
    const page = openPage();
    if (loaded) await page.loadGovernanceThread(KEY);
    refuseDeletes();

    expect((await page.clearGovernanceThread(KEY)).success).toBe(false);
    expect(server.docs.size).toBe(1);
  });

  it("does not report a discard as complete while signed out", async () => {
    server.put("alice", KEY, payload([entry("a")]), PROJECT);
    user = null;

    expect((await openPage().purgeProjectData(PROJECT)).success).toBe(false);
  });

  it("completes a discard in an organization", async () => {
    tenant = "org";
    user = null;

    expect((await openPage().purgeProjectData(PROJECT)).success).toBe(true);
  });
});
