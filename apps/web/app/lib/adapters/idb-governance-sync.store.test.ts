import { beforeEach, describe, expect, it, vi } from "vitest";

const idb = vi.hoisted(() => ({ store: new Map<string, unknown>() }));
vi.mock("idb-keyval", () => ({
  get: vi.fn(async (key: string) => idb.store.get(key)),
  update: vi.fn(async (key: string, updater: (val: unknown) => unknown) => {
    idb.store.set(key, structuredClone(updater(idb.store.get(key))));
  }),
}));

import { update } from "idb-keyval";
import { IDBGovernanceSyncStore } from "./idb-governance-sync.store";
import type { GovernanceStamp } from "./idb-governance-sync.store";

const KEY = "hexagen:governance-sync";
const stamp: GovernanceStamp = { ownerId: "u", rev: 3, unsent: ["a"] };

describe("IDBGovernanceSyncStore", () => {
  beforeEach(() => {
    idb.store.clear();
  });

  it("keeps stamps per thread, each change in one update", async () => {
    const store = new IDBGovernanceSyncStore();
    await store.change((stamps) => stamps.set("k1", stamp));
    await store.change((stamps) =>
      stamps.set("k2", {
        ownerId: "u",
        rev: null,
        unsent: [],
        discarded: true,
      }),
    );
    await store.change((stamps) => stamps.delete("k1"));

    expect([...(await store.readAll())]).toEqual([
      ["k2", { ownerId: "u", rev: null, unsent: [], discarded: true }],
    ]);
    expect(vi.mocked(update)).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["nothing", undefined],
    ["a plain object", { k1: stamp }],
    ["a list", [["k1", stamp]]],
  ])("reads %s as no stamps", async (_name, stored) => {
    idb.store.set(KEY, stored);
    expect((await new IDBGovernanceSyncStore().readAll()).size).toBe(0);
  });

  it("leaves out entries that are not stamps, and fields it does not know", async () => {
    idb.store.set(
      KEY,
      new Map<unknown, unknown>([
        ["good", { ...stamp, unknown: 1 }],
        [1, stamp],
        ["null", null],
        ["no owner", { ...stamp, ownerId: "" }],
        ["negative", { ...stamp, rev: -1 }],
        ["fraction", { ...stamp, rev: 1.5 }],
        ["no unsent list", { ownerId: "u", rev: 1 }],
        ["ids not text", { ...stamp, unsent: [1] }],
        ["discarded as text", { ...stamp, discarded: "yes" }],
      ]),
    );
    expect([...(await new IDBGovernanceSyncStore().readAll())]).toEqual([
      ["good", stamp],
    ]);
  });
});
