import { afterEach, describe, expect, it, vi } from "vitest";
import { LEGACY_MODEL_MIGRATION } from "@hexagen/local-llm";
import { readAndMigrateLastModelId } from "./storage-keys";

const denied = () => {
  throw new DOMException("denied", "SecurityError");
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("readAndMigrateLastModelId", () => {
  it("answers null when storage cannot be read", () => {
    vi.stubGlobal("localStorage", { getItem: denied, setItem: denied });
    expect(readAndMigrateLastModelId()).toBeNull();
  });

  it("still returns the migrated id when it cannot be written back", () => {
    const [legacy, current] = Object.entries(LEGACY_MODEL_MIGRATION)[0] ?? [];
    expect(legacy).toBeTruthy();
    vi.stubGlobal("localStorage", { getItem: () => legacy, setItem: denied });
    expect(readAndMigrateLastModelId()).toBe(current);
  });
});
