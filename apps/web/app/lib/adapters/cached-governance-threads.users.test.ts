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
