import { afterEach, describe, it, vi } from "vitest";
import assert from "node:assert";
import {
  createQuotaStore,
  DEFAULT_USER_LIMITS,
  quotaDbPath,
} from "../quota-store";

describe("quota-store", () => {
  it("counts a request and reports remaining", () => {
    const store = createQuotaStore(":memory:");
    const r = store.consume("s1", "generation");
    assert.strictEqual(r.allowed, true);
    assert.strictEqual(r.used, 1);
    assert.strictEqual(r.limit, DEFAULT_USER_LIMITS.generation);
    assert.strictEqual(r.remaining, DEFAULT_USER_LIMITS.generation - 1);
    store.close();
  });

  it("denies once the daily cap is reached, without over-counting", () => {
    const store = createQuotaStore(":memory:");
    for (let i = 0; i < DEFAULT_USER_LIMITS.generation; i++) {
      assert.strictEqual(store.consume("s", "generation").allowed, true);
    }
    const over = store.consume("s", "generation");
    assert.strictEqual(over.allowed, false);
    assert.strictEqual(over.remaining, 0);
    assert.strictEqual(over.used, DEFAULT_USER_LIMITS.generation); // capped, not limit+1
    // A second over-limit call stays denied and still doesn't count up.
    assert.strictEqual(
      store.consume("s", "generation").used,
      DEFAULT_USER_LIMITS.generation,
    );
    store.close();
  });

  it("tracks kinds independently (generation cap doesn't touch chat)", () => {
    const store = createQuotaStore(":memory:");
    for (let i = 0; i < DEFAULT_USER_LIMITS.generation; i++) {
      store.consume("s", "generation");
    }
    assert.strictEqual(store.consume("s", "generation").allowed, false);
    assert.strictEqual(store.consume("s", "chat").allowed, true);
    store.close();
  });

  it("tracks sessions independently", () => {
    const store = createQuotaStore(":memory:");
    for (let i = 0; i < DEFAULT_USER_LIMITS.generation; i++) {
      store.consume("a", "generation");
    }
    assert.strictEqual(store.consume("a", "generation").allowed, false);
    assert.strictEqual(store.consume("b", "generation").allowed, true);
    store.close();
  });

  it("resets across a UTC-midnight day rollover", () => {
    const store = createQuotaStore(":memory:");
    const lateJun14 = Date.UTC(2026, 5, 14, 23, 0); // 23:00 UTC
    for (let i = 0; i < DEFAULT_USER_LIMITS.chat; i++) {
      store.consume("s", "chat", lateJun14);
    }
    assert.strictEqual(store.consume("s", "chat", lateJun14).allowed, false);

    const earlyJun15 = Date.UTC(2026, 5, 15, 1, 0); // 01:00 UTC next day
    const after = store.consume("s", "chat", earlyJun15);
    assert.strictEqual(after.allowed, true);
    assert.strictEqual(after.used, 1);
    store.close();
  });

  it("reports resetAt as the next UTC midnight", () => {
    const store = createQuotaStore(":memory:");
    const now = Date.UTC(2026, 5, 14, 10, 30);
    const r = store.consume("s", "generation", now);
    assert.strictEqual(r.resetAt, Date.UTC(2026, 5, 15, 0, 0, 0, 0));
    store.close();
  });

  it("peek does not consume; snapshot covers every kind", () => {
    const store = createQuotaStore(":memory:");
    store.consume("s", "generation");
    assert.strictEqual(store.peek("s", "generation").used, 1);
    assert.strictEqual(store.peek("s", "generation").used, 1); // still 1

    const snap = store.snapshot("s");
    assert.strictEqual(snap.generation.used, 1);
    assert.strictEqual(
      snap.generation.remaining,
      DEFAULT_USER_LIMITS.generation - 1,
    );
    assert.strictEqual(snap.chat.used, 0);
    store.close();
  });

  it("meters the scan kind independently of generation and chat", () => {
    const store = createQuotaStore(":memory:");
    for (let i = 0; i < DEFAULT_USER_LIMITS.scan; i++) {
      assert.strictEqual(store.consume("s", "scan").allowed, true);
    }
    const over = store.consume("s", "scan");
    assert.strictEqual(over.allowed, false);
    assert.strictEqual(over.used, DEFAULT_USER_LIMITS.scan); // capped, not limit+1

    // A spent scan budget must not touch the LLM budgets, or vice versa.
    assert.strictEqual(store.consume("s", "generation").allowed, true);
    assert.strictEqual(store.consume("s", "chat").allowed, true);
    store.close();
  });

  it("meters the bootstrap kind on its own", () => {
    const store = createQuotaStore(":memory:");
    for (let i = 0; i < DEFAULT_USER_LIMITS.bootstrap; i++) {
      assert.strictEqual(store.consume("s", "bootstrap").allowed, true);
    }
    assert.strictEqual(store.consume("s", "bootstrap").allowed, false);

    assert.strictEqual(store.consume("s", "generation").allowed, true);
    assert.strictEqual(store.consume("s", "chat").allowed, true);
    store.close();
  });

  // Guards the `KINDS = Object.keys(DEFAULT_USER_LIMITS)` derivation: a hand-listed
  // array silently drops a newly added kind from both snapshot helpers.
  it("snapshot includes every kind in DEFAULT_USER_LIMITS, including scan", () => {
    const store = createQuotaStore(":memory:");
    store.consume("s", "scan");
    const snap = store.snapshot("s");
    assert.deepStrictEqual(
      Object.keys(snap).sort(),
      Object.keys(DEFAULT_USER_LIMITS).sort(),
    );
    assert.strictEqual(snap.scan.used, 1);
    assert.strictEqual(snap.scan.limit, DEFAULT_USER_LIMITS.scan);
    assert.strictEqual(snap.scan.remaining, DEFAULT_USER_LIMITS.scan - 1);
    store.close();
  });
});

describe("quotaDbPath", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(["", "  "])("treats QUOTA_DB_PATH=%j as unset", (value) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("QUOTA_DB_PATH", value);
    assert.strictEqual(quotaDbPath(), "/data/quota.db");
  });
});

describe("refund", () => {
  it("gives a counted request back, never below zero", () => {
    const store = createQuotaStore(":memory:");
    store.consume("a", "generation");
    store.consume("b", "generation");
    store.refund("a", "generation", { includeTotal: false });
    store.refund("a", "generation", { includeTotal: true });
    assert.strictEqual(store.peek("a", "generation").used, 0);
    assert.strictEqual(store.peek("b", "generation").used, 1);
    assert.strictEqual(store.peek("total", "generation").used, 1);
    store.close();
  });
});
