import { MODEL_PREFERENCE_KEYS } from "./model-preference-keys.js";

export interface ModelPreferencesStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const isBrowser: boolean = (() => {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.localStorage !== "undefined"
    );
  } catch {
    return false;
  }
})();

function getStorage(): ModelPreferencesStorage | null {
  if (!isBrowser) return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The stored value, or `null` when there is none or it cannot be read. */
function readItem(key: string): string | null {
  try {
    return getStorage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function getAutoLoadEnabled(): boolean {
  return readItem(MODEL_PREFERENCE_KEYS.AUTO_LOAD_ENABLED) === "true";
}

export function getHasEnabledLocalModels(): boolean {
  return readItem(MODEL_PREFERENCE_KEYS.HAS_ENABLED_LOCAL_MODELS) !== null;
}

export function getHasEnabledLocalModelsFlag(): boolean {
  return readItem(MODEL_PREFERENCE_KEYS.HAS_ENABLED_LOCAL_MODELS) === "true";
}

export function removeEnginePreferenceKeys(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(MODEL_PREFERENCE_KEYS.AUTO_LOAD_ENABLED);
    storage.removeItem(MODEL_PREFERENCE_KEYS.LAST_MODEL_ID);
  } catch {
    // Best effort.
  }
}

export function saveEngineInitSuccess(modelId: string): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(MODEL_PREFERENCE_KEYS.AUTO_LOAD_ENABLED, "true");
    storage.setItem(MODEL_PREFERENCE_KEYS.LAST_MODEL_ID, modelId);
    if (
      storage.getItem(MODEL_PREFERENCE_KEYS.HAS_ENABLED_LOCAL_MODELS) !== "true"
    ) {
      storage.setItem(MODEL_PREFERENCE_KEYS.HAS_ENABLED_LOCAL_MODELS, "true");
    }
  } catch {
    // Best effort: the engine is running either way.
  }
}

export function backfillHasEnabledForMigration(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    // Read directly, not through `readItem`: a flag that cannot be read must
    // not count as absent here, or it would be overwritten.
    if (
      storage.getItem(MODEL_PREFERENCE_KEYS.AUTO_LOAD_ENABLED) === "true" &&
      storage.getItem(MODEL_PREFERENCE_KEYS.HAS_ENABLED_LOCAL_MODELS) === null
    ) {
      storage.setItem(MODEL_PREFERENCE_KEYS.HAS_ENABLED_LOCAL_MODELS, "true");
    }
  } catch {
    // Best effort: the next start tries again.
  }
}

export function resetLocalAIConfig(): string[] {
  const storage = getStorage();
  if (!storage) return [];

  const clearedKeys: string[] = [];

  const directKeys = [
    MODEL_PREFERENCE_KEYS.HAS_ENABLED_LOCAL_MODELS,
    MODEL_PREFERENCE_KEYS.LAST_MODEL_ID,
    MODEL_PREFERENCE_KEYS.AUTO_LOAD_ENABLED,
    "hexagen:model-verification-cache",
  ];

  try {
    for (const key of directKeys) {
      if (storage.getItem(key) !== null) {
        storage.removeItem(key);
        clearedKeys.push(key);
      }
    }

    if (
      "length" in storage &&
      typeof (storage as Record<string, unknown>).key === "function"
    ) {
      const ls = storage as unknown as Storage;
      const prefix = MODEL_PREFERENCE_KEYS.MODEL_CACHE_METADATA_PREFIX;
      const keysToClear: string[] = [];
      for (let i = 0; i < ls.length; i++) {
        const key = ls.key(i);
        if (key && key.startsWith(prefix)) {
          keysToClear.push(key);
        }
      }
      for (const key of keysToClear) {
        storage.removeItem(key);
        clearedKeys.push(key);
      }
    }
  } catch {
    // Best effort. Only keys that were really removed are reported.
  }

  return clearedKeys;
}
