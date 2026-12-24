import { beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";

vi.mock("next-auth/jwt", () => ({
  getToken: vi.fn(async () => ({ sub: "user-1" })),
}));
vi.mock("@/lib/wire.server", () => ({ getGenerateProject: vi.fn() }));

import { POST } from "../route";
import { getGenerateProject } from "@/lib/wire.server";
import { ExportError } from "@hexagen/project-generation";

const execute = vi.fn();

function post(): Promise<Response> {
  return POST(
    new NextRequest("http://localhost/api/export/zip", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "p1", manifest: { system: "test" } }),
    }),
  );
}

describe("POST /api/export/zip", () => {
  beforeEach(() => {
    execute.mockReset();
    vi.mocked(getGenerateProject).mockReturnValue({ execute } as never);
  });

  it("answers 400 to an invalid manifest and 500 to any other failure", async () => {
    execute.mockResolvedValueOnce({
      success: false,
      error: new ExportError("Bad name", "manifest-invalid"),
    });
    assert.equal((await post()).status, 400);

    execute.mockResolvedValueOnce({
      success: false,
      error: new ExportError("Export failed"),
    });
    assert.equal((await post()).status, 500);
  });
});
