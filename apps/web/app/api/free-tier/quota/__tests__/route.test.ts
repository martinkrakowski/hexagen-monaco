import { describe, it, vi, beforeEach, afterEach } from "vitest";
import assert from "node:assert";
import { NextRequest } from "next/server";
import { GET } from "../route";
import { TEST_SUB_COOKIE } from "../../../../../test-support/signed-in";
import {
  DEFAULT_USER_LIMITS,
  getQuotaStore,
} from "../../../../../lib/quota-store";

vi.mock(
  "next-auth/jwt",
  async () =>
    (await import("../../../../../test-support/signed-in")).signedInJwt,
);

function get(sub: string): NextRequest {
  const headers = new Headers({ cookie: `${TEST_SUB_COOKIE}=${sub}` });
  return new NextRequest("http://localhost/api/free-tier/quota", { headers });
}

describe("GET /api/free-tier/quota", () => {
  // Freeze time at a mid-day UTC instant so consume() and the route's snapshot()
  // bucket to the same day — a run straddling UTC midnight would otherwise read a
  // fresh day and flake.
  beforeEach(() =>
    vi.useFakeTimers({
      now: Date.UTC(2026, 5, 14, 12, 0, 0),
      toFake: ["Date"],
    }),
  );
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("returns the account's own full snapshot", async () => {
    getQuotaStore().consume("user:other", "generation");
    const res = await GET(get("fresh"));
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    const body = await res.json();
    assert.strictEqual(body.generation.used, 0);
    assert.strictEqual(body.generation.limit, DEFAULT_USER_LIMITS.generation);
    assert.strictEqual(body.chat.remaining, DEFAULT_USER_LIMITS.chat);
    assert.strictEqual(body.total, undefined);
  });

  it("reflects consumed quota without consuming again", async () => {
    getQuotaStore().consume("user:known", "generation");
    getQuotaStore().consume("user:known", "generation");

    const body = await (await GET(get("known"))).json();
    assert.strictEqual(body.generation.used, 2);
    assert.strictEqual(
      body.generation.remaining,
      DEFAULT_USER_LIMITS.generation - 2,
    );

    // A second read must not have consumed anything.
    const again = await GET(get("known"));
    assert.strictEqual((await again.json()).generation.used, 2);
  });

  it("answers 503, not a full allowance, when the counter fails", async () => {
    vi.spyOn(getQuotaStore(), "snapshot").mockImplementation(() => {
      throw new Error("db unavailable");
    });
    assert.strictEqual((await GET(get("a"))).status, 503);
  });
});
