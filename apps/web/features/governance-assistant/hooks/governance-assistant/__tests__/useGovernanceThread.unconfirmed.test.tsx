import { describe, it, vi, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import { renderHook, act } from "@testing-library/react";
import type { ChatPersistencePort } from "@hexagen/local-llm";

const harness = vi.hoisted(() => ({
  user: null as string | null,
  store: new Map<string, unknown>(),
  port: null as unknown,
}));

vi.mock("idb-keyval", () => ({
  get: vi.fn(async (key: string) => harness.store.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    harness.store.set(key, value);
  }),
  del: vi.fn(async (key: string) => {
    harness.store.delete(key);
  }),
}));

vi.mock("@/lib/wire", () => ({
  getChatPersistence: () => harness.port,
}));

import { OwnerCheckedChatPersistence } from "../../../../../app/lib/adapters/owner-checked-chat-persistence.adapter";
import { useGovernanceThread } from "../useGovernanceThread";

const kept = [{ id: "kept", questionLabel: "q", answer: "a" }];
const threads = new Map<string, unknown[]>();
const NONE: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  harness.user = null;
  harness.store.clear();
  harness.store.set("hexagen:governance-owner:key", "user-alice");
  threads.set("key", kept);
  harness.port = new OwnerCheckedChatPersistence(
    {
      loadGovernanceThread: async (key: string) => ({
        success: true,
        value: threads.get(key) ?? [],
      }),
      saveGovernanceThread: async (key: string, entries: unknown[]) => {
        threads.set(key, entries);
        return { success: true, value: undefined };
      },
    } as unknown as ChatPersistencePort,
    async () => null,
    async () => harness.user,
  );
});

afterEach(() => vi.useRealTimers());

const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

describe("useGovernanceThread before the sign-in is confirmed", () => {
  it("stays unloaded, then opens the stored thread", async () => {
    const { result } = renderHook(() =>
      useGovernanceThread({
        contextKey: "key",
        adoptionSources: NONE,
        messages: [],
        isStreaming: false,
      }),
    );
    await tick(0);
    assert.equal(result.current.ownerNotice, "unconfirmed");
    assert.equal(result.current.threadLoaded, false);
    assert.equal(result.current.threadLoadingRef.current, true);

    harness.user = "user-alice";
    await tick(5_000);
    assert.equal(result.current.ownerNotice, null);
    assert.equal(result.current.threadLoaded, true);
    assert.deepEqual(result.current.conversationThread, kept);
    assert.deepEqual(threads.get("key"), kept);
  });
});
