import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";

const signIn = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("next-auth/react", () => ({ signIn, useSession: vi.fn() }));

import { signInToApp } from "../useAppSession";

describe("signInToApp", () => {
  it("passes no scope, so the provider's identity-only one applies", async () => {
    await signInToApp("/projects");
    assert.deepEqual(signIn.mock.calls, [
      ["github", { callbackUrl: "/projects" }],
    ]);
  });
});
