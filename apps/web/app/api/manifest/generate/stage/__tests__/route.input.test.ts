import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  DESCRIPTION_MAX_LENGTH,
  ExecuteFullStagedGenerationUseCase,
} from "@hexagen/agentic-interaction";

/** The description limit, checked before a quota unit and before the run. */

const quota = vi.hoisted(() => ({ enforceDailyQuota: vi.fn() }));
vi.mock("../../../../../../lib/enforce-quota", () => quota);

const { POST } = await import("../route");

let execute: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  quota.enforceDailyQuota.mockReset();
  quota.enforceDailyQuota.mockReturnValue({ ok: true, headers: {} });
  execute = vi
    .spyOn(ExecuteFullStagedGenerationUseCase.prototype, "execute")
    .mockResolvedValue({ success: false, error: new Error("stopped") });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function post(length: number): Promise<Response> {
  return POST(
    new NextRequest("http://localhost/api/manifest/generate/stage", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": `10.17.0.${length % 250}`,
      },
      body: JSON.stringify({ description: "x".repeat(length) }),
    }),
  );
}

describe("POST /api/manifest/generate/stage — description length", () => {
  it("runs a description of exactly the limit", async () => {
    const response = await post(DESCRIPTION_MAX_LENGTH);
    expect(response.status).toBe(200);
    await response.text();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("refuses one character more, without using quota", async () => {
    const response = await post(DESCRIPTION_MAX_LENGTH + 1);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      type: "error",
      message: "Description too long. Maximum 50,000 characters allowed.",
    });
    expect(quota.enforceDailyQuota).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
});
