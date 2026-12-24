import { describe, it, vi, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import {
  GitHubRepositoryWriterAdapter,
  type RepositoryWriterPort,
} from "@hexagen/external-integration";

vi.mock("next-auth/jwt", () => ({ getToken: vi.fn() }));
vi.mock("@/lib/wire.server", () => ({ getRepositoryWriter: vi.fn() }));
vi.mock("../../../../../lib/platform/brownfield-guard", () => ({
  guardBrownfieldProject: vi.fn(),
}));

import { POST } from "../route";
import { checkRateLimit } from "../../../../../lib/rate-limiter";
import { getToken } from "next-auth/jwt";
import { getRepositoryWriter } from "@/lib/wire.server";
import { guardBrownfieldProject } from "../../../../../lib/platform/brownfield-guard";

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 5_000;
const MAX_PATH_CHARS = 512;
const PER_MINUTE = 20;

const commitFiles = vi.fn<RepositoryWriterPort["commitFiles"]>();

// The limiter's counts live as long as the module, so each test has its own user.
let users = 0;
function signIn(claims: Record<string, unknown> = {}) {
  users += 1;
  vi.mocked(getToken).mockResolvedValue({
    sub: `user-${users}`,
    accessToken: "gho_test",
    ...claims,
  } as never);
}

// What the publish route returns and the client keeps (GitHubLink).
const githubLink = {
  owner: "octocat",
  repo: "hexagen-app",
  branch: "main",
  defaultBranch: "main",
  lastCommitSha: null as string | null,
  htmlUrl: "https://github.com/octocat/hexagen-app",
};

const validBody = {
  projectId: "p1",
  githubLink,
  files: { "src/index.ts": "export {};\n" } as Record<string, string>,
  message: "Update from HexaGen editor",
};

function raw(body: string): NextRequest {
  return new NextRequest("http://localhost/api/push/github", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

const post = (body: unknown) => POST(raw(JSON.stringify(body)));

/** A valid request body of exactly `bytes` bytes. */
function bodyOfSize(bytes: number): string {
  const empty = JSON.stringify({ ...validBody, files: { a: "" } });
  return JSON.stringify({
    ...validBody,
    files: { a: "x".repeat(bytes - empty.length) },
  });
}

const manyFiles = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, ""]));

beforeEach(() => {
  signIn();
  commitFiles.mockReset().mockResolvedValue({
    success: true,
    value: { commitSha: "abc", commitUrl: "https://github.com/c/abc" },
  });
  vi.mocked(getRepositoryWriter).mockReturnValue({ commitFiles });
  vi.mocked(guardBrownfieldProject).mockReset().mockResolvedValue(null);
});

afterEach(() => vi.unstubAllGlobals());

describe("POST /api/push/github body size", () => {
  it("accepts a body at the limit", async () => {
    const res = await POST(raw(bodyOfSize(MAX_BYTES)));
    assert.equal(res.status, 200);
  });

  it("answers 413 to one byte more, without pushing", async () => {
    const res = await POST(raw(bodyOfSize(MAX_BYTES + 1)));
    assert.equal(res.status, 413);
    assert.deepEqual(await res.json(), { error: "Request body is too large" });
    assert.equal(commitFiles.mock.calls.length, 0);
  });

  it("counts a chunked body that declares no Content-Length", async () => {
    const bytes = new TextEncoder().encode(bodyOfSize(MAX_BYTES + 1));
    let sent = 0;
    const request = new NextRequest("http://localhost/api/push/github", {
      method: "POST",
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= bytes.length) return controller.close();
          controller.enqueue(bytes.subarray(sent, (sent += 1024 * 1024)));
        },
      }),
      duplex: "half",
    });
    assert.equal(request.headers.get("content-length"), null);
    const res = await POST(request);
    assert.equal(res.status, 413);
    assert.equal(commitFiles.mock.calls.length, 0);
  });
});

describe("POST /api/push/github body shape", () => {
  it.each(["{", "null", "[]", '"x"'])(
    "answers 400 to the body %s",
    async (body) => {
      const res = await POST(raw(body));
      assert.equal(res.status, 400);
      assert.equal(typeof (await res.json()).error, "string");
    },
  );

  it.each([1, true, ["p1"], { id: "p1" }])(
    "answers 400 to projectId %j before the brownfield guard",
    async (projectId) => {
      const res = await post({ ...validBody, projectId });
      assert.equal(res.status, 400);
      assert.equal(vi.mocked(guardBrownfieldProject).mock.calls.length, 0);
      assert.equal(commitFiles.mock.calls.length, 0);
    },
  );

  it.each([
    ["githubLink", undefined],
    ["githubLink", "octocat/hexagen-app"],
    ["githubLink", []],
    ["githubLink", { ...githubLink, owner: 1 }],
    ["githubLink", { ...githubLink, owner: "" }],
    ["githubLink", { ...githubLink, repo: ["r"] }],
    ["githubLink", { ...githubLink, branch: 1 }],
    ["githubLink", { ...githubLink, defaultBranch: {} }],
    ["githubLink", { ...githubLink, lastCommitSha: 1 }],
    ["githubLink", { ...githubLink, htmlUrl: false }],
    ["files", undefined],
    ["files", ["a"]],
    ["files", "a"],
    ["files", { a: 1 }],
    ["message", 1],
    ["message", { text: "m" }],
  ])("answers 400 to %s = %j", async (field, value) => {
    const res = await post({ ...validBody, [field]: value });
    assert.equal(res.status, 400);
    assert.equal(commitFiles.mock.calls.length, 0);
  });

  it.each([
    ["as the client sends it", validBody],
    [
      "after an earlier push",
      { ...validBody, githubLink: { ...githubLink, lastCommitSha: "abc" } },
    ],
    [
      "with only the link fields the writer needs",
      { files: validBody.files, githubLink: { owner: "o", repo: "r" } },
    ],
  ])("pushes a request %s", async (_label, body) => {
    const res = await post(body);
    assert.equal(res.status, 200);
    assert.equal(commitFiles.mock.calls.length, 1);
    assert.deepEqual(commitFiles.mock.calls[0]![0], body.githubLink);
    assert.deepEqual(commitFiles.mock.calls[0]![1], body.files);
  });

  it("accepts the most files allowed and refuses one more", async () => {
    const at = await post({ ...validBody, files: manyFiles(MAX_FILES) });
    assert.equal(at.status, 200);
    const over = await post({ ...validBody, files: manyFiles(MAX_FILES + 1) });
    assert.equal(over.status, 400);
    assert.equal(commitFiles.mock.calls.length, 1);
  });

  it("accepts the longest path allowed and refuses one more", async () => {
    const path = "p".repeat(MAX_PATH_CHARS);
    const at = await post({ ...validBody, files: { [path]: "" } });
    assert.equal(at.status, 200);
    const over = await post({ ...validBody, files: { [`${path}p`]: "" } });
    assert.equal(over.status, 400);
    assert.equal(commitFiles.mock.calls.length, 1);
  });
});

describe("POST /api/push/github file paths", () => {
  it.each(["../a", "a/../b", "/etc/a", "", "a//b", ".git/config", "a/.GIT/x"])(
    "refuses %j with nothing sent to GitHub",
    async (path) => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      vi.mocked(getRepositoryWriter).mockReturnValue(
        new GitHubRepositoryWriterAdapter(),
      );
      const res = await post({ ...validBody, files: { [path]: "x" } });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).code, "invalid-target");
      assert.equal(fetch.mock.calls.length, 0);
    },
  );
});

describe("POST /api/push/github order of answers", () => {
  const badFiles = { ...validBody, files: 1 };

  it("asks for sign-in before looking at the files", async () => {
    signIn({ accessToken: undefined });
    const res = await post(badFiles);
    assert.equal(res.status, 401);
    assert.equal((await res.json()).code, "reauth_required");
  });

  it("asks for publish access before looking at the files", async () => {
    signIn({ githubScope: "read:user,user:email" });
    const res = await post(badFiles);
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, "publish_access_required");
  });

  it("returns the brownfield refusal before the token is read", async () => {
    vi.mocked(guardBrownfieldProject).mockResolvedValue(
      Response.json({ error: "brownfield_mode" }, { status: 409 }) as never,
    );
    signIn({ accessToken: undefined });
    const res = await post(badFiles);
    assert.equal(res.status, 409);
  });
});

describe("POST /api/push/github rate limit", () => {
  async function useUp() {
    for (let i = 0; i < PER_MINUTE; i += 1) {
      assert.equal((await post(validBody)).status, 200);
    }
  }

  it("answers 429 past the limit, without pushing", async () => {
    await useUp();
    const res = await post(validBody);
    assert.equal(res.status, 429);
    assert.deepEqual(await res.json(), {
      error: "Too many requests. Please try again in a minute.",
    });
    assert.ok(Number(res.headers.get("retry-after")) >= 1);
    assert.equal(commitFiles.mock.calls.length, PER_MINUTE);
  });

  it("gives each user a budget of their own", async () => {
    await useUp();
    assert.equal((await post(validBody)).status, 429);
    signIn();
    assert.equal((await post(validBody)).status, 200);
  });

  it("keeps its count apart from other limits on the same user", async () => {
    const sub = `user-${users}`;
    for (let i = 0; i < PER_MINUTE; i += 1) {
      checkRateLimit(raw("{}"), PER_MINUTE, 60_000, sub);
    }
    assert.equal((await post(validBody)).status, 200);
  });

  it("does not count a request refused for want of publish access", async () => {
    const sub = `user-${users}`;
    signIn({ sub, githubScope: "read:user" });
    for (let i = 0; i < PER_MINUTE; i += 1) await post(validBody);
    signIn({ sub });
    assert.equal((await post(validBody)).status, 200);
  });
});
