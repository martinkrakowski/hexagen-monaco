import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";

const wire = vi.hoisted(() => ({
  getModifyArchitectureUseCase: vi.fn(),
  getTransactionManager: vi.fn(),
  getManifestMutation: vi.fn(),
  getLintValidation: vi.fn(),
  findMonorepoRoot: vi.fn(),
  MonorepoRootNotFoundError: class extends Error {},
}));
vi.mock("@/lib/wire.server", () => wire);
vi.mock("@/lib/wire.shared", () => ({
  createWebLogger: () => ({ info: vi.fn(), errorWithException: vi.fn() }),
}));

import { POST as modify } from "../../api/architecture/modify/route";
import { POST as accept } from "../../api/architecture/modify/accept/route";
import { POST as reject } from "../../api/architecture/modify/reject/route";
import { POST as stream } from "../../api/architecture/modify/stream/route";

describe("architecture editing switched off", () => {
  for (const [path, handler] of [
    ["modify", modify],
    ["modify/accept", accept],
    ["modify/reject", reject],
    ["modify/stream", stream],
  ] as const) {
    it(`answers 404 on ${path} without reaching the composition root`, async () => {
      const res = await handler(
        new NextRequest(`http://localhost/api/architecture/${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ intent: "add a context", transactionId: "t" }),
        }),
      );

      assert.equal(res.status, 404);
      for (const fn of Object.values(wire)) {
        if (vi.isMockFunction(fn)) assert.equal(fn.mock.calls.length, 0);
      }
    });
  }
});
