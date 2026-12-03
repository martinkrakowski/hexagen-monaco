// git-since.test.ts – `--since <git-ref>` scope resolution (issue #907)
//
// Contract under test (dispatch HXI907 §2.A + §5):
//   - changed `packages/<mod>/**` paths map to affected bounded contexts;
//   - `.architecture/**`, root config (`package.json`, `tsconfig.base.json`,
//     `turbo.json`, `.prettierrc.json`), `apps/**` and unknown packages fall
//     back to a FULL check;
//   - invalid ref, missing git binary, non-git directory and execFile
//     failure all fail closed to a full check;
//   - shell-metacharacter / flag-injection refs are rejected safely (the ref
//     is passed as execFile argv — never a shell string — and validated
//     against a conservative charset first).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import {
  isSafeGitRef,
  parseDiffNameOnlyZ,
  parseStatusPorcelainZ,
  resolveSinceScope,
} from "../../../src/incremental/git-since.js";

const silentLogger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  errorWithException: () => {},
};

let fixtureRoot: string | null = null;

afterEach(async () => {
  if (fixtureRoot) {
    await fs.rm(fixtureRoot, { recursive: true, force: true });
    fixtureRoot = null;
  }
});

async function makeGitRepo(): Promise<string> {
  fixtureRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "hexagen-git-since-"),
  );
  const git = (...args: string[]): void => {
    execFileSync("git", ["-C", fixtureRoot!, ...args], { stdio: "pipe" });
  };
  git("init", "-q");
  git("config", "user.email", "test@test.invalid");
  git("config", "user.name", "Test");
  await fs.writeFile(path.join(fixtureRoot, "README.md"), "base\n");
  git("add", "-A");
  git("commit", "-qm", "baseline");
  return fixtureRoot;
}

function resolve(repo: string, gitRef: string, moduleNames: string[]) {
  return resolveSinceScope({
    gitRef,
    workspaceRoot: repo,
    moduleNames,
    logger: silentLogger,
  });
}

function expectFull(
  result: Awaited<ReturnType<typeof resolveSinceScope>>,
  reasonMatch?: RegExp,
): void {
  assert.equal(result.kind, "full");
  if (reasonMatch) {
    assert.match(
      result.reason,
      reasonMatch,
      `unexpected fallback reason: ${result.reason}`,
    );
  }
}

describe("resolveSinceScope — scoped mapping", () => {
  it("maps changed packages/<mod> files to the affected bounded context", async () => {
    const repo = await makeGitRepo();
    const base = execFileSync(
      "git",
      ["-C", repo, "rev-parse", "HEAD"],
    ).toString().trim();
    await fs.mkdir(path.join(repo, "packages", "alpha"), { recursive: true });
    await fs.writeFile(
      path.join(repo, "packages", "alpha", "widget.ts"),
      "export const a = 1;\n",
    );
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "alpha change"]);

    const result = await resolve(repo, base, ["alpha", "beta"]);
    assert.deepEqual(
      result,
      { kind: "scoped", modules: ["alpha"] },
    );
  });

  it("includes uncommitted and untracked changes from git status", async () => {
    const repo = await makeGitRepo();
    // Commit the module skeleton first so git status emits per-FILE records
    // (a fully-untracked directory collapses to `packages/<mod>/`).
    await fs.mkdir(path.join(repo, "packages", "beta"), { recursive: true });
    await fs.writeFile(
      path.join(repo, "packages", "beta", "svc.ts"),
      "export const b = 0;\n",
    );
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "beta baseline"]);
    // Uncommitted modification + untracked file inside the tracked module.
    await fs.writeFile(
      path.join(repo, "packages", "beta", "svc.ts"),
      "export const b = 1;\n",
    );
    await fs.writeFile(
      path.join(repo, "packages", "beta", "new.ts"),
      "export const n = 1;\n",
    );

    const result = await resolve(repo, "HEAD", ["alpha", "beta"]);
    assert.deepEqual(result, { kind: "scoped", modules: ["beta"] });
  });

  it("a collapsed untracked packages/ directory falls back to a full check", async () => {
    const repo = await makeGitRepo();
    await fs.mkdir(path.join(repo, "packages", "brand-new"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(repo, "packages", "brand-new", "x.ts"),
      "x\n",
    );
    const result = await resolve(repo, "HEAD", ["alpha", "brand-new"]);
    expectFull(result);
  });

  it("returns an empty scoped set when nothing changed since the ref", async () => {
    const repo = await makeGitRepo();
    const result = await resolve(repo, "HEAD", ["alpha"]);
    assert.deepEqual(result, { kind: "scoped", modules: [] });
  });

  it("an uncommitted rename OUT of a non-bounded-context package falls back to a full check (the origin path must survive parsing)", async () => {
    const repo = await makeGitRepo();
    // Track a file in a package that is NOT a bounded context, then stage a
    // rename into a known context. `git status -z` emits the destination and
    // the origin as a paired record; dropping the origin would scope the run
    // to `alpha` alone and hide the unknown-package deletion.
    await fs.mkdir(path.join(repo, "packages", "unknown"), { recursive: true });
    await fs.writeFile(path.join(repo, "packages", "unknown", "x.ts"), "x\n");
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "unknown baseline"]);
    await fs.mkdir(path.join(repo, "packages", "alpha"), { recursive: true });
    execFileSync("git", [
      "-C",
      repo,
      "mv",
      "packages/unknown/x.ts",
      "packages/alpha/y.ts",
    ]);

    const result = await resolve(repo, "HEAD", ["alpha"]);
    expectFull(result, /packages\/unknown/);
  });
});

describe("resolveSinceScope — global invalidation triggers (full fallback)", () => {
  const triggers: Array<{ name: string; make: (repo: string) => Promise<void> }> = [
    {
      name: ".architecture/** change",
      make: async (repo) => {
        await fs.mkdir(path.join(repo, ".architecture"), { recursive: true });
        await fs.writeFile(
          path.join(repo, ".architecture", "manifest.yaml"),
          "system: x\n",
        );
      },
    },
    {
      name: "root package.json change",
      make: async (repo) => {
        await fs.writeFile(
          path.join(repo, "package.json"),
          '{"name":"x"}\n',
        );
      },
    },
    {
      name: "tsconfig.base.json change",
      make: async (repo) => {
        await fs.writeFile(path.join(repo, "tsconfig.base.json"), "{}\n");
      },
    },
    {
      name: "turbo.json change",
      make: async (repo) => {
        await fs.writeFile(path.join(repo, "turbo.json"), "{}\n");
      },
    },
    {
      name: ".prettierrc.json change",
      make: async (repo) => {
        await fs.writeFile(path.join(repo, ".prettierrc.json"), "{}\n");
      },
    },
    {
      name: "apps/** change",
      make: async (repo) => {
        await fs.mkdir(path.join(repo, "apps", "web"), { recursive: true });
        await fs.writeFile(path.join(repo, "apps", "web", "page.tsx"), "x\n");
      },
    },
    {
      name: "non-bounded-context package change",
      make: async (repo) => {
        await fs.mkdir(path.join(repo, "packages", "unknown"), {
          recursive: true,
        });
        await fs.writeFile(
          path.join(repo, "packages", "unknown", "x.ts"),
          "x\n",
        );
      },
    },
    {
      name: "tools/** change",
      make: async (repo) => {
        await fs.mkdir(path.join(repo, "tools", "cli"), { recursive: true });
        await fs.writeFile(path.join(repo, "tools", "cli", "x.ts"), "x\n");
      },
    },
  ];

  for (const trigger of triggers) {
    it(`falls back to a full check on ${trigger.name}`, async () => {
      const repo = await makeGitRepo();
      await trigger.make(repo);
      const result = await resolve(repo, "HEAD", ["alpha", "beta"]);
      expectFull(result);
    });
  }
});

describe("resolveSinceScope — fail-closed fallbacks", () => {
  it("falls back on an invalid/unknown git ref", async () => {
    const repo = await makeGitRepo();
    const result = await resolve(repo, "definitely-not-a-ref", ["alpha"]);
    expectFull(result, /could not resolve --since/);
  });

  it("falls back when the git binary is missing", async () => {
    const repo = await makeGitRepo();
    const result = await resolveSinceScope({
      gitRef: "HEAD",
      workspaceRoot: repo,
      moduleNames: ["alpha"],
      logger: silentLogger,
      gitPath: "/nonexistent/hexagen-test-git-binary",
    });
    expectFull(result, /could not resolve --since/);
  });

  it("falls back outside a git repository", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-non-git-"));
    try {
      const result = await resolveSinceScope({
        gitRef: "HEAD",
        workspaceRoot: dir,
        moduleNames: ["alpha"],
        logger: silentLogger,
      });
      expectFull(result, /could not resolve --since/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects flag-injection refs without exec'ing anything unsafe", async () => {
    const repo = await makeGitRepo();
    for (const ref of [
      "--output=/tmp/hexagen-pwned",
      "-z",
      "main;rm -rf /",
      "HEAD ../elsewhere",
      "",
      "../escape",
      "a..b",
    ]) {
      const result = await resolve(repo, ref, ["alpha"]);
      expectFull(result, /unsafe or malformed git ref/);
    }
    assert.ok(
      !(await fs
        .stat("/tmp/hexagen-pwned")
        .then(() => true)
        .catch(() => false)),
      "a flag-injection ref must not have produced an output file",
    );
  });
});

describe("isSafeGitRef", () => {
  it("accepts typical refs", () => {
    for (const ref of ["HEAD", "main", "origin/main", "v1.2.3", "abc12345"])
      assert.equal(isSafeGitRef(ref), true, ref);
  });
  it("rejects injection and traversal shapes", () => {
    for (const ref of [
      "-z",
      "--all",
      "a..b",
      "a b",
      "main;reset",
      "",
      ".hidden",
      "x$IFS",
      42,
      null,
    ])
      assert.equal(isSafeGitRef(ref), false, String(ref));
  });
});

describe("porcelain -z parsers", () => {
  it("parses diff --name-only -z with a trailing NUL", () => {
    assert.deepEqual(parseDiffNameOnlyZ("a.ts\0b.ts\0"), ["a.ts", "b.ts"]);
  });

  it("throws on an empty diff record that is not the trailing one", () => {
    assert.throws(() => parseDiffNameOnlyZ("a.ts\0\0b.ts\0"));
  });

  it("parses status records keeping BOTH rename paths (destination and origin)", () => {
    const out = parseStatusPorcelainZ(
      "?? new.ts\0 M edited.ts\0R  renamed.ts\0original.ts\0",
    );
    assert.deepEqual(out, [
      "new.ts",
      "edited.ts",
      "renamed.ts",
      "original.ts",
    ]);
  });

  it("throws on malformed status records", () => {
    assert.throws(() => parseStatusPorcelainZ("garbage\0"));
    assert.throws(() => parseStatusPorcelainZ("R  renamed.ts\0\0 M x\0"));
  });
});
