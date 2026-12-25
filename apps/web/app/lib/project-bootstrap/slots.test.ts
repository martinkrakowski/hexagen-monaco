// @vitest-environment node
import { afterEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { acquireBootstrapSlot, bootstrapSlotAvailable } from "./slots";

const held: Array<() => void> = [];

function take(): boolean {
  const release = acquireBootstrapSlot();
  if (release) held.push(release);
  return release !== null;
}

afterEach(() => {
  for (const release of held.splice(0)) release();
  vi.unstubAllEnvs();
});

describe("bootstrap slots", () => {
  it("a missing or zero concurrency setting still caps at two", () => {
    for (const setting of [undefined, "", "0", "-1", "1.5", "many"]) {
      vi.stubEnv("BOOTSTRAP_MAX_CONCURRENT", setting);
      assert.deepEqual([take(), take(), take()], [true, true, false]);
      for (const release of held.splice(0)) release();
    }
  });

  it("follows a whole number of one or more", () => {
    vi.stubEnv("BOOTSTRAP_MAX_CONCURRENT", "1");
    assert.deepEqual([take(), take()], [true, false]);
  });

  it("frees a slot once, however often it is released", () => {
    vi.stubEnv("BOOTSTRAP_MAX_CONCURRENT", "1");
    const release = acquireBootstrapSlot();
    assert.ok(release);
    release();
    release();
    assert.equal(bootstrapSlotAvailable(), true);
    assert.deepEqual([take(), take()], [true, false]);
  });
});
