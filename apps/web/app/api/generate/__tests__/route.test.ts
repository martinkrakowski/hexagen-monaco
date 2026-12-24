import { beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";

vi.mock("next-auth/jwt", () => ({ getToken: vi.fn() }));
vi.mock("@/lib/wire.server", () => ({ getGenerateProject: vi.fn() }));

import { POST } from "../route";
import { getToken } from "next-auth/jwt";
import { getGenerateProject } from "@/lib/wire.server";
import { ExportError } from "@hexagen/project-generation";

function post(destination: "archive" | "github"): Promise<Response> {
  return POST(
    new NextRequest("http://localhost/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        destination,
        manifest: { system: "test-system" },
        githubConfig: { repoName: "hexagen-app", isPrivate: true },
      }),
    }),
  );
}

describe("POST /api/generate", () => {
  const execute = vi.fn();

  beforeEach(() => {
    execute.mockReset();
    execute.mockResolvedValue({
      success: true,
      value: { project: { name: "p", files: new Map() } },
    });
    vi.mocked(getGenerateProject).mockReturnValue({ execute } as never);
    vi.mocked(getToken).mockResolvedValue({
      sub: "user-1",
      accessToken: "gho_test",
      login: "octocat",
      githubScope: "read:user,user:email",
    } as never);
  });

  it("refuses the GitHub destination when the grant is identity only", async () => {
    const res = await post("github");
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, "publish_access_required");
    assert.equal(execute.mock.calls.length, 0);
  });

  it("generates an archive with the same session", async () => {
    const res = await post("archive");
    assert.equal(res.status, 200);
    assert.equal(execute.mock.calls.length, 1);
  });

  it("answers 400 to an invalid manifest and 500 to any other failure", async () => {
    execute.mockResolvedValueOnce({
      success: false,
      error: new ExportError("Bad name", "manifest-invalid"),
    });
    assert.equal((await post("archive")).status, 400);

    execute.mockResolvedValueOnce({
      success: false,
      error: new ExportError("Export failed"),
    });
    assert.equal((await post("archive")).status, 500);
  });
});
