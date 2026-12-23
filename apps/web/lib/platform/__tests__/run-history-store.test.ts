// @vitest-environment node
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { BACKENDS, openBackend } from "../../../test-support/platform-backends";
import {
  computeCostCents,
  createRunHistoryRepository,
} from "../run-history-store";

const telemetry = {
  stage: 3,
  label: "Port Mapping",
  durationMs: 1200,
  usedLLM: true,
  retryCount: 1,
  inputTokensEstimate: 1000,
  outputTokensActual: 400,
  servedFromCache: false,
  summary: "mapped 4 ports",
  modelName: "mercury-2",
};

/**
 * Noon UTC, `daysAgo` days back from the real clock. These records are read
 * through stores built by the platform store, which use `Date.now`, so they are
 * seeded relative to now to stay inside any window a test asks for, and snapped
 * to noon so a pair lands on one UTC day. Window edges are tested below with a
 * fixed clock.
 */
function noonUtcDaysAgo(daysAgo: number): number {
  const d = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
  return Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    12,
    0,
    0,
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** A fixed instant, well away from a UTC day boundary. */
const FIXED_NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

describe("run history + price table", () => {
  it("computes cost-per-run from the seeded price table", () => {
    const cents = computeCostCents(1000, 400, {
      usdPer1kInput: 0.25,
      usdPer1kOutput: 1.25,
    });
    assert.equal(cents, 75);
    assert.equal(computeCostCents(10, 10, null), null);
  });
});

describe.each(BACKENDS)("run history store (%s)", (kind) => {
  it("persists telemetry and groups a daily trend", async () => {
    const backend = await openBackend(kind);
    try {
      const store = backend.store;
      const runs = store.runsFor("owner-a");
      const day = noonUtcDaysAgo(1);
      const first = await runs.record({
        runId: "run-1",
        projectId: "11111111-1111-4111-8111-111111111111",
        telemetry,
        now: day,
      });
      assert.ok(first.success);
      assert.equal(first.value.model, "mercury-2");
      assert.equal(first.value.costCents, 75);
      await runs.record({
        runId: "run-1",
        telemetry: { ...telemetry, stage: 4, label: "Adapter Assignment" },
        now: day + 1,
      });
      await runs.record({
        runId: "run-2",
        telemetry: { ...telemetry, modelName: "unknown-model" },
        now: day + 2,
      });

      const listed = await runs.list({ limit: 10 });
      assert.equal(listed.length, 3);
      assert.equal(listed[0]?.runId, "run-2");
      assert.equal(listed[0]?.costCents, null);

      const trend = await runs.trend(30);
      assert.equal(trend.length, 1);
      assert.equal(trend[0]?.runs, 2);
      assert.equal((await store.runsFor("owner-b").list()).length, 0);
    } finally {
      await backend.close();
    }
  });

  it("upserts the same owner/run/stage so reconnects do not double cost", async () => {
    const backend = await openBackend(kind);
    try {
      const store = backend.store;
      const runs = store.runsFor("owner-a");
      const day = noonUtcDaysAgo(1);
      await runs.record({
        runId: "run-1",
        telemetry,
        now: day,
      });
      await runs.record({
        runId: "run-1",
        telemetry: { ...telemetry, durationMs: 2400 },
        now: day + 10,
      });
      const listed = await runs.list({ limit: 10 });
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.durationMs, 2400);
      const trend = await runs.trend(30);
      assert.equal(trend.length, 1);
      assert.equal(trend[0]?.runs, 1);
      assert.equal(trend[0]?.costCents, 75);
    } finally {
      await backend.close();
    }
  });

  it("R1 createdAt is a number on record and on list, and both flags round-trip as true and false", async () => {
    const backend = await openBackend(kind);
    try {
      const store = backend.store;
      const runs = store.runsFor("owner-a");
      const now = noonUtcDaysAgo(0);
      const first = await runs.record({
        runId: "run-1",
        telemetry: {
          ...telemetry,
          stage: 3,
          servedFromCache: true,
          usedLLM: false,
        },
        now,
      });
      assert.ok(first.success);
      assert.equal(typeof first.value.createdAt, "number");
      assert.equal(first.value.createdAt, now);
      assert.equal(first.value.servedFromCache, true);
      assert.equal(first.value.usedLlm, false);
      const second = await runs.record({
        runId: "run-2",
        telemetry: {
          ...telemetry,
          stage: 3,
          servedFromCache: false,
          usedLLM: true,
        },
        now,
      });
      assert.ok(second.success);
      assert.equal(typeof second.value.createdAt, "number");
      assert.equal(second.value.createdAt, now);
      assert.equal(second.value.servedFromCache, false);
      assert.equal(second.value.usedLlm, true);
    } finally {
      await backend.close();
    }
  });

  it("R2 the same owner, run and stage is one row; a different stage, run or owner is another", async () => {
    const backend = await openBackend(kind);
    try {
      const store = backend.store;
      const runs = store.runsFor("owner-a");
      const day = noonUtcDaysAgo(1);
      await runs.record({
        runId: "run-1",
        telemetry: { ...telemetry, stage: 3, summary: "first" },
        now: day,
      });
      await runs.record({
        runId: "run-1",
        telemetry: { ...telemetry, stage: 3, summary: "second" },
        now: day + 10,
      });
      const listed = await runs.list({ limit: 10 });
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.summary, "second");
      assert.equal(listed[0]?.createdAt, day + 10);

      await runs.record({
        runId: "run-1",
        telemetry: { ...telemetry, stage: 4, summary: "stage-4" },
        now: day + 20,
      });
      const listed2 = await runs.list({ limit: 10 });
      assert.equal(listed2.length, 2);

      const other = store.runsFor("owner-b");
      await other.record({
        runId: "run-1",
        telemetry: { ...telemetry, stage: 3, summary: "owner-b" },
        now: day + 30,
      });
      const listed3 = await runs.list({ limit: 10 });
      assert.equal(listed3.length, 2);
    } finally {
      await backend.close();
    }
  });

  it("R3 list honours limit, orders newest first and filters by project", async () => {
    const backend = await openBackend(kind);
    try {
      const store = backend.store;
      const runs = store.runsFor("owner-a");
      const d = noonUtcDaysAgo(1);
      const projA = "11111111-1111-4111-8111-111111111111";
      const projB = "22222222-2222-4222-8222-222222222222";
      await runs.record({
        runId: "r1",
        projectId: projA,
        telemetry: { ...telemetry, stage: 3 },
        now: d,
      });
      await runs.record({
        runId: "r2",
        projectId: projB,
        telemetry: { ...telemetry, stage: 3 },
        now: d + 1,
      });
      await runs.record({
        runId: "r3",
        projectId: projA,
        telemetry: { ...telemetry, stage: 3 },
        now: d + 2,
      });

      const limited = await runs.list({ limit: 2 });
      assert.equal(limited.length, 2);
      assert.equal(limited[0]?.runId, "r3");
      assert.equal(limited[1]?.runId, "r2");

      const forProjA = await runs.list({ projectId: projA });
      assert.equal(forProjA.length, 2);
      assert.equal(forProjA[0]?.runId, "r3");
      assert.equal(forProjA[1]?.runId, "r1");

      const all = await runs.list();
      assert.equal(all.length, 3);

      const otherOwner = store.runsFor("owner-b");
      assert.equal((await otherOwner.list()).length, 0);
    } finally {
      await backend.close();
    }
  });

  it("R4 the trend groups by UTC day, counts distinct runs, and excludes events before the window", async () => {
    const backend = await openBackend(kind);
    try {
      const runs = createRunHistoryRepository(
        backend.db,
        "owner-a",
        () => FIXED_NOW,
      );
      const midnight = Date.UTC(2026, 0, 15);
      const prevDay = midnight - 1;

      // Day boundary: two events same run on prevDay (distinct → 1), one on today
      await runs.record({ runId: "run-a", telemetry, now: prevDay });
      await runs.record({
        runId: "run-a",
        telemetry: { ...telemetry, stage: 4 },
        now: prevDay,
      });
      await runs.record({ runId: "run-b", telemetry, now: midnight });

      const trend = await runs.trend(30);
      assert.equal(trend.length, 2);
      assert.equal(trend[0]?.day, "2026-01-14");
      assert.equal(trend[1]?.day, "2026-01-15");
      assert.equal(typeof trend[0]?.runs, "number");
      assert.equal(trend[0]?.runs, 1);
      assert.equal(typeof trend[0]?.costCents, "number");
      assert.equal(trend[0]?.costCents, 150);
    } finally {
      await backend.close();
    }
  });

  it("the trend window ends exactly `days` before the injected clock, per owner", async () => {
    const backend = await openBackend(kind);
    try {
      const runsA = createRunHistoryRepository(
        backend.db,
        "owner-a",
        () => FIXED_NOW,
      );
      const runsB = createRunHistoryRepository(
        backend.db,
        "owner-b",
        () => FIXED_NOW,
      );
      const edge = FIXED_NOW - DAY_MS;
      await runsA.record({ runId: "on-edge", telemetry, now: edge });
      await runsA.record({ runId: "outside", telemetry, now: edge - 1 });
      await runsB.record({ runId: "other", telemetry, now: FIXED_NOW });

      const trend = await runsA.trend(1);
      assert.deepStrictEqual(trend, [
        { day: "2026-01-14", runs: 1, costCents: 75 },
      ]);
    } finally {
      await backend.close();
    }
  });

  it("the trend window follows Date.now when no clock is given", async () => {
    const backend = await openBackend(kind);
    try {
      const runs = createRunHistoryRepository(backend.db, "owner-a");
      const now = Date.now();
      await runs.record({
        runId: "inside",
        telemetry,
        now: now - 23 * 60 * 60 * 1000,
      });
      await runs.record({
        runId: "outside",
        telemetry,
        now: now - 25 * 60 * 60 * 1000,
      });

      const trend = await runs.trend(1);
      assert.equal(trend.length, 1);
      assert.equal(trend[0]?.runs, 1);
    } finally {
      await backend.close();
    }
  });

  it("R5 price lookup finds the seeded price and the provider-prefixed alias", async () => {
    const backend = await openBackend(kind);
    try {
      const store = backend.store;
      const runs = store.runsFor("owner-a");
      const now = noonUtcDaysAgo(1);
      const withPrice = await runs.record({
        runId: "run-1",
        telemetry: { ...telemetry, modelName: "gpt-4o" },
        now,
      });
      assert.ok(withPrice.success);
      assert.notEqual(withPrice.value.costCents, null);
      const withAlias = await runs.record({
        runId: "run-2",
        telemetry: { ...telemetry, modelName: "openai/gpt-4o" },
        now,
      });
      assert.ok(withAlias.success);
      assert.notEqual(withAlias.value.costCents, null);
      const withNone = await runs.record({
        runId: "run-3",
        telemetry: { ...telemetry, modelName: "nonexistent-model" },
        now,
      });
      assert.ok(withNone.success);
      assert.equal(withNone.value.costCents, null);
    } finally {
      await backend.close();
    }
  });

  it("R6 a fractional duration is stored rounded and does not fail", async () => {
    const backend = await openBackend(kind);
    try {
      const store = backend.store;
      const runs = store.runsFor("owner-a");
      const recorded = await runs.record({
        runId: "run-1",
        telemetry: { ...telemetry, durationMs: 12.5 },
        now: noonUtcDaysAgo(1),
      });
      assert.ok(recorded.success);
      assert.equal(recorded.value.durationMs, 13);
    } finally {
      await backend.close();
    }
  });

  it("refuses a run whose computed cost overflows cost_cents and stores nothing", async () => {
    const backend = await openBackend(kind);
    try {
      const store = backend.store;
      const runs = store.runsFor("owner-a");
      const result = await runs.record({
        runId: "run-1",
        telemetry: {
          ...telemetry,
          modelName: "gpt-4o",
          inputTokensEstimate: 2147483647,
          outputTokensActual: 2147483647,
        },
        now: noonUtcDaysAgo(1),
      });
      assert.equal(result.success, false);
      if (!result.success) {
        assert.equal(result.error.kind, "InvalidInput");
      }
      assert.equal((await runs.list({ limit: 10 })).length, 0);
    } finally {
      await backend.close();
    }
  });
});
