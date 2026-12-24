// @vitest-environment node
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { encode } from "next-auth/jwt";
import { enforceDailyQuota } from "../enforce-quota";
import { createQuotaStore, type QuotaStore } from "../quota-store";

const TEST_SECRET = "test-only-secret";

/** A real NextAuth session cookie for `sub`, so the token is truly verified. */
async function sessionCookie(sub: string): Promise<string> {
  const token = await encode({ token: { sub }, secret: TEST_SECRET });
  return `next-auth.session-token=${token}`;
}

async function as(
  sub: string | null,
  extra: Record<string, string> = {},
): Promise<NextRequest> {
  const headers = new Headers(extra);
  if (sub) headers.set("cookie", await sessionCookie(sub));
  return new NextRequest("http://localhost/api/llm/chat", { headers });
}

async function passed(
  store: QuotaStore,
  sub: string,
  kind: "generation" | "chat",
  calls: number,
): Promise<number> {
  const request = await as(sub);
  const gates = await Promise.all(
    Array.from({ length: calls }, () =>
      enforceDailyQuota(request, kind, store),
    ),
  );
  return gates.filter((gate) => gate.ok).length;
}

describe("daily limits per account", () => {
  let store: QuotaStore;

  beforeEach(() => {
    vi.stubEnv("NEXTAUTH_SECRET", TEST_SECRET);
    store = createQuotaStore(":memory:");
  });
  afterEach(() => {
    store.close();
    vi.unstubAllEnvs();
  });

  it("uses 3 generations and 30 chat messages per account", async () => {
    assert.equal(await passed(store, "a", "generation", 5), 3);
    assert.equal(await passed(store, "a", "chat", 35), 30);
  });

  it("lets exactly the limit through for calls at the same time", async () => {
    vi.stubEnv("QUOTA_USER_CHAT", "10");
    assert.equal(await passed(store, "a", "chat", 20), 10);
  });

  it("counts two sessions of one account together", async () => {
    assert.equal(await passed(store, "a", "generation", 2), 2);
    // A new sign-in: another token and no other cookie.
    assert.equal(await passed(store, "a", "generation", 2), 1);
  });

  it("does not share a count between two accounts", async () => {
    assert.equal(await passed(store, "a", "generation", 3), 3);
    assert.equal(await passed(store, "b", "generation", 3), 3);
  });

  it("stops a new account at the total, and changes no count", async () => {
    vi.stubEnv("QUOTA_GLOBAL_GENERATION", "2");
    assert.equal(await passed(store, "a", "generation", 2), 2);

    const gate = await enforceDailyQuota(await as("b"), "generation", store);
    assert.ok(!gate.ok);
    assert.equal(gate.status, 429);
    assert.equal(
      gate.message,
      "The free service has reached its limit for today. It resets at midnight UTC.",
    );
    const body = (await gate.response.json()) as Record<string, unknown>;
    assert.equal(body.limit, undefined);
    assert.equal(store.peek("user:b", "generation").used, 0);
    assert.equal(store.peek("total", "generation").used, 2);
  });

  it("says which limit was reached and when it resets", async () => {
    vi.stubEnv("QUOTA_USER_GENERATION", "0");
    const gate = await enforceDailyQuota(await as("a"), "generation", store);
    assert.ok(!gate.ok);
    assert.equal(
      gate.message,
      "You've reached the free-tier daily limit of 0 generations. It resets at midnight UTC.",
    );
    assert.ok(Number(gate.headers["Retry-After"]) > 0);
  });

  it.each(["", "abc", "-1", "1.5", "Infinity", "1e3"])(
    "uses the built-in number for the setting %j",
    async (value) => {
      vi.stubEnv("QUOTA_USER_GENERATION", value);
      vi.stubEnv("QUOTA_GLOBAL_CHAT", value);
      assert.equal(await passed(store, "a", "generation", 5), 3);
      assert.equal(store.peek("user:a", "chat").limit, 30);
    },
  );

  it("starts again on the next UTC day", () => {
    const noon = Date.UTC(2026, 0, 1, 12);
    for (let i = 0; i < 3; i++) store.consume("user:a", "generation", noon);
    assert.equal(store.consume("user:a", "generation", noon).allowed, false);
    const next = Date.UTC(2026, 0, 2);
    assert.equal(store.consume("user:a", "generation", next).allowed, true);
  });

  it("keeps the counts across a restart, also with two open handles", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "quota-"));
    try {
      const file = path.join(dir, "quota.db");
      const first = createQuotaStore(file);
      const second = createQuotaStore(file);
      first.consume("user:a", "generation");
      second.consume("user:a", "generation");
      first.consume("user:a", "generation");
      first.close();
      second.close();
      const reopened = createQuotaStore(file);
      assert.equal(reopened.consume("user:a", "generation").limitedBy, "user");
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses with a 503 when the counter fails", async () => {
    const broken = {
      consume() {
        throw new Error("db unavailable");
      },
    } as unknown as QuotaStore;
    const gate = await enforceDailyQuota(await as("a"), "chat", broken);
    assert.ok(!gate.ok);
    assert.equal(gate.status, 503);
  });

  it("refuses a request with no verified session", async () => {
    const forged = await as(null, {
      cookie: "next-auth.session-token=forged",
      "x-user-id": "a",
    });
    const gate = await enforceDailyQuota(forged, "chat", store);
    assert.ok(!gate.ok);
    assert.equal(gate.status, 401);
    assert.equal(store.peek("total", "chat").used, 0);
  });
});
