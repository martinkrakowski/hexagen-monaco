import { beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { MODEL_PREFERENCE_KEYS } from "../../src/infrastructure/adapters/model-preference-keys.js";

/**
 * A browser that passes the module's load-time probe and then refuses. The
 * probe runs once, so `window` is stubbed before the import; see the companion
 * `model-preference-storage.test.ts`.
 */
const denied = (): never => {
  throw new Error("SecurityError");
};

const entries = new Map<string, string>();
const working = {
  getItem: (key: string): string | null => entries.get(key) ?? null,
  setItem: (key: string, value: string): void => void entries.set(key, value),
  removeItem: (key: string): void => void entries.delete(key),
};
let current: () => typeof working = () => working;
vi.stubGlobal("window", {
  get localStorage() {
    return current();
  },
});

const adapter =
  await import("../../src/infrastructure/adapters/model-preference-storage.js");

const { AUTO_LOAD_ENABLED, HAS_ENABLED_LOCAL_MODELS, LAST_MODEL_ID } =
  MODEL_PREFERENCE_KEYS;

beforeEach(() => {
  entries.clear();
  current = () => working;
});

const everyCall: Array<[string, () => unknown, unknown]> = [
  ["getAutoLoadEnabled", adapter.getAutoLoadEnabled, false],
  ["getHasEnabledLocalModels", adapter.getHasEnabledLocalModels, false],
  ["getHasEnabledLocalModelsFlag", adapter.getHasEnabledLocalModelsFlag, false],
  ["removeEnginePreferenceKeys", adapter.removeEnginePreferenceKeys, undefined],
  [
    "saveEngineInitSuccess",
    () => adapter.saveEngineInitSuccess("model"),
    undefined,
  ],
  [
    "backfillHasEnabledForMigration",
    adapter.backfillHasEnabledForMigration,
    undefined,
  ],
  ["resetLocalAIConfig", adapter.resetLocalAIConfig, []],
];

describe("model preferences in a browser that refuses storage", () => {
  for (const [name, call, nothingStored] of everyCall) {
    it(`${name} answers "nothing stored" when the store itself is refused`, () => {
      current = denied;
      assert.deepEqual(call(), nothingStored);
    });

    it(`${name} answers "nothing stored" when every access is refused`, () => {
      current = () => ({
        getItem: denied,
        setItem: denied,
        removeItem: denied,
      });
      assert.deepEqual(call(), nothingStored);
    });
  }

  it("backfill does not overwrite a flag it could not read", () => {
    entries.set(AUTO_LOAD_ENABLED, "true");
    entries.set(HAS_ENABLED_LOCAL_MODELS, "false");
    current = () => ({
      ...working,
      getItem: (key) =>
        key === HAS_ENABLED_LOCAL_MODELS ? denied() : working.getItem(key),
    });

    adapter.backfillHasEnabledForMigration();

    assert.equal(entries.get(HAS_ENABLED_LOCAL_MODELS), "false");
  });

  it("reset reports only the keys that were really removed", () => {
    entries.set(HAS_ENABLED_LOCAL_MODELS, "true");
    entries.set(LAST_MODEL_ID, "model");
    current = () => ({
      ...working,
      removeItem: (key) =>
        key === LAST_MODEL_ID ? denied() : working.removeItem(key),
    });

    assert.deepEqual(adapter.resetLocalAIConfig(), [HAS_ENABLED_LOCAL_MODELS]);
    assert.equal(entries.get(LAST_MODEL_ID), "model");
  });
});
