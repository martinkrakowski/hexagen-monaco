import { describe, it, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GitHubExporterAdapter } from "../../infrastructure/adapters/github-exporter.adapter.js";
import { GitHubGitDataClient } from "../../infrastructure/adapters/github-git-data.client.js";
import { GitHubRepositoryWriterAdapter } from "../../infrastructure/adapters/github-repository-writer.adapter.js";
import {
  isValidBranchName,
  isValidFilePath,
  isValidOwner,
  isValidRepoName,
} from "../../infrastructure/adapters/github-names.js";
import { InMemoryGitForge } from "../doubles/in-memory-git-forge.double.js";

const original = globalThis.fetch;
let requests: string[] = [];
let forge: InMemoryGitForge;

beforeEach(() => {
  requests = [];
  forge = new InMemoryGitForge();
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    return forge.fetch(url, init);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = original;
});

describe("GitHub name and path rules", () => {
  const cases: Array<[(v: unknown) => boolean, unknown[], unknown[]]> = [
    [
      isValidOwner,
      ["octocat", "my-org", "name_co", "a"],
      ["", "a/b", "..", "a?b", "-a", "a".repeat(40), 5],
    ],
    [
      isValidRepoName,
      ["app", "my.app_1-x", ".github"],
      ["", ".", "..", "a/b", "a b", "a#b", "%2e", "a".repeat(101), null],
    ],
    [
      isValidBranchName,
      ["main", "feature/x-1", "release/v1.2", "fix/#12", "caf\u00e9"],
      ["", "-x", "/x", "x/", "a//b", "a..b", "a b", "a?b", "a.lock", ".a/b"],
    ],
    [
      isValidFilePath,
      ["a.ts", "src/app/[id]/(x)/page.tsx", ".gitignore", ".github/a.yml"],
      ["", "/a", "a/", "a//b", "../a", "a/./b", ".git/config", "a/.GIT/x"],
    ],
  ];

  it("accepts ordinary values and refuses the rest", () => {
    for (const [rule, accepted, refused] of cases) {
      for (const v of accepted)
        assert.equal(rule(v), true, `${rule.name} ${v}`);
      for (const v of refused)
        assert.equal(rule(v), false, `${rule.name} ${v}`);
    }
  });
});

describe("GitHub write paths", () => {
  let sourceDir: string;

  beforeEach(async () => {
    sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-target-"));
    await fs.writeFile(path.join(sourceDir, "a.txt"), "a");
  });
  afterEach(async () => {
    await fs.rm(sourceDir, { recursive: true, force: true });
  });

  const publish = (over: Record<string, unknown> = {}) =>
    new GitHubExporterAdapter().export(sourceDir, {
      destination: "github",
      github: {
        token: "t",
        owner: "octocat",
        repoName: "app",
        isPrivate: true,
        ...over,
      },
    });

  it("publishes nothing when the existing repository is not there", async () => {
    const result = await publish({ existingRepository: true });

    assert.equal(result.success, false);
    assert.equal(result.errorCode, "repository-not-found");
    assert.match(result.error ?? "", /octocat\/app was not found/);
    assert.deepEqual(requests, ["GET /user", "GET /repos/octocat/app"]);
  });

  it("publishes into an existing repository on a new branch without a create call", async () => {
    forge.seed({ "keep.txt": "k" });

    const result = await publish({ existingRepository: true });

    assert.equal(result.success, true);
    assert.match(result.defaultBranch ?? "", /^hexagen-publish-/);
    assert.ok(!requests.includes("POST /user/repos"));
  });

  it("sends no request for an invalid owner or repository name", async () => {
    for (const over of [{ owner: "a/../b" }, { repoName: "x/y" }]) {
      const result = await publish(over);
      assert.equal(result.errorCode, "invalid-target");
    }
    assert.deepEqual(requests, []);
  });

  it("sends no request for an invalid link or file path on push", async () => {
    const link = { owner: "octocat", repo: "app", branch: "main" };
    const writer = new GitHubRepositoryWriterAdapter();
    const attempts = [
      writer.commitFiles({ ...link, repo: "a?b" }, { a: "1" }, "m", "t"),
      writer.commitFiles({ ...link, branch: "a..b" }, { a: "1" }, "m", "t"),
      writer.commitFiles(link, { "../a": "1" }, "m", "t"),
    ];
    for (const result of await Promise.all(attempts)) {
      assert.ok(!result.success);
      assert.equal(result.error.code, "invalid-target");
    }
    assert.deepEqual(requests, []);
  });

  it("checks names in the shared client too, and encodes branch segments", async () => {
    const client = new GitHubGitDataClient();
    await assert.rejects(client.createBlob("t", "o", "..", "x"), /Invalid/);
    await assert.rejects(
      client.createTree("t", "o", "r", [
        { path: "/a", mode: "100644", type: "blob" },
      ]),
      /Invalid file path/,
    );
    assert.deepEqual(requests, []);

    await client.getBranchHeadSha("t", "octocat", "app", "fix/#12");
    assert.deepEqual(requests, [
      "GET /repos/octocat/app/git/ref/heads/fix/%2312",
    ]);
  });
});
