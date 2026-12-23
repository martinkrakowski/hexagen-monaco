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
        // A hole, which structured cloning keeps.
        ["sparse ids", { ...stamp, unsent: new Array<string>(2) }],
        ["discarded as text", { ...stamp, discarded: "yes" }],
      ]),
    );
    expect([...(await new IDBGovernanceSyncStore().readAll())]).toEqual([
      ["good", stamp],
    ]);
  });

  const long = "x".repeat(4_097);
  const many = Array.from({ length: 20_001 }, (_, i) => String(i));
  const oversized: [string, Map<string, GovernanceStamp>][] = [
    ["too many stamps", new Map(many.map((key) => [key, stamp]))],
    ["too many ids", new Map([["k", { ...stamp, unsent: many }]])],
    ["a key too long", new Map([[long, stamp]])],
    ["an owner too long", new Map([["k", { ...stamp, ownerId: long }]])],
    ["an id too long", new Map([["k", { ...stamp, unsent: [long] }]])],
  ];

  it.each(oversized)(
    "refuses a record with %s as a whole and leaves it stored",
    async (_name, stored) => {
      idb.store.set(KEY, stored);
      const store = new IDBGovernanceSyncStore();

      await expect(store.readAll()).rejects.toThrow("too large");
      await expect(store.change((s) => s.clear())).rejects.toThrow("too large");
      expect(idb.store.get(KEY)).toBe(stored);
    },
  );

  it.each(oversized)(
    "does not write a record with %s, and stays readable",
    async (_name, wanted) => {
      const store = new IDBGovernanceSyncStore();
      await store.change((stamps) => stamps.set("good", stamp));

      const grow = store.change((stamps) => {
        for (const [key, value] of wanted) stamps.set(key, value);
      });

      await expect(grow).rejects.toThrow("too large");
      expect([...(await store.readAll())]).toEqual([["good", stamp]]);
    },
  );
});
