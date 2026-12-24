import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { TEST_SUB_COOKIE } from "../../../../../../test-support/signed-in";
import {
  getQuotaStore,
  DEFAULT_USER_LIMITS,
} from "../../../../../../lib/quota-store";
import { GITHUB_SCAN_ENV_VAR } from "@/lib/project-scan/clone";
import {
  MAX_SCAN_LAYOUT_EXCERPT_CHARS,
  MAX_SCAN_REPORT_CHARS,
} from "@/lib/project-scan/limits";
import { scanChildEnv } from "@/lib/project-scan/scan-child";
import type { ProjectScanResponse } from "@/lib/project-scan/types";
import { resolveInstallationRoot } from "@/lib/project-scan/workspace-root";
import { readDetectedPackages } from "../../../../../../features/brownfield/BrownfieldFlow/scan-artifacts";
import { validateLayoutRows } from "../../../../../../features/brownfield/LayoutRatify/layout-draft";
import { isProjectScanResponse } from "../../../../../../features/brownfield/ScanProgress/scan-stream";

/* ------------------------------------------------------------------ */
/* Doubles                                                             */
/* ------------------------------------------------------------------ */

vi.mock(
  "next-auth/jwt",
  async () =>
    (await import("../../../../../../test-support/signed-in")).signedInJwt,
);
const cloneRepository = vi.hoisted(() => vi.fn());
const preflightRepository = vi.hoisted(() => vi.fn());
const cleanup = vi.hoisted(() => vi.fn(async () => {}));
const resolveHexagenBin = vi.hoisted(() => vi.fn(() => null as string | null));
const removeInstalledPackages = vi.hoisted(() =>
  vi.fn(async (_scanDir: string) => {}),
);
const execFileMock = vi.hoisted(() =>
  vi.fn(
    (
      _file: string,
      _args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      callback(null, "", "");
    },
  ),
);

// The runner behind the callback shape of `execFile`, as the cases below use it.
vi.mock("@/lib/project-scan/run-in-process-group", () => ({
  runInProcessGroup: (file: string, args: string[], options: unknown) =>
    new Promise((resolve, reject) => {
      execFileMock(file, args, options, (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout, stderr });
      });
    }),
}));

vi.mock("@/lib/project-scan/clone", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/project-scan/clone")>();
  return {
    ...actual,
    // The bounding itself is unit-tested in clone.test.ts. Here the doubles
    // exist so the route's ORDERING and ERROR SURFACE can be asserted without
    // touching the network or spawning git.
    cloneRepository,
    preflightRepository,
    // Returns a Result now: workspace creation can fail (the base is writable
    // only because the image pre-creates and chowns it), and rollback can fail
    // on top of that, which throwing could not express.
    createCloneWorkspace: async () => ({
      ok: true,
      workspace: {
        repoDir: "/tmp/hexagen-clone-test/repo",
        homeDir: "/tmp/hexagen-clone-test/home",
        cleanup,
      },
    }),
  };
});

vi.mock("@/lib/project-scan/hexagen-bin", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/project-scan/hexagen-bin")>();
  return { ...actual, resolveHexagenBin };
});

vi.mock("@/lib/project-scan/scan-child", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/project-scan/scan-child")>();
  return { ...actual, removeInstalledPackages };
});

vi.mock("@/lib/monorepo-root", () => ({
  findMonorepoRoot: () => "/repo",
}));

const rateLimitAllowed = vi.hoisted(() => ({ value: true }));
vi.mock("../../../../../../lib/rate-limiter", () => ({
  checkRateLimit: () =>
    rateLimitAllowed.value
      ? { allowed: true }
      : { allowed: false, retryAfter: 30_000 },
}));

import { GET, POST } from "../route";

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const ORIGIN = "http://localhost";

function postJson(
  body: unknown,
  options: { sid?: string; origin?: string } = {},
): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  // `Host` as well as `Origin`. The same-origin guard builds the request's own
  // effective origin from the Host header, and `new NextRequest(url)` does NOT
  // synthesize one -- so sending Origin alone leaves the guard with nothing to
  // compare against and every request 403s before it reaches the code under
  // test. Setting both is also the shape a real browser request has.
  headers.set("host", new URL(ORIGIN).host);
  headers.set("origin", options.origin ?? ORIGIN);
  if (options.sid) {
    headers.set("cookie", `${TEST_SUB_COOKIE}=${options.sid}`);
  }
  const request = new NextRequest(`${ORIGIN}/api/projects/scan/github`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return POST(request);
}

async function frames(response: Response): Promise<Record<string, unknown>[]> {
  const text = await response.text();
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const VALID_BODY = {
  name: "checkout-service",
  repoUrl: "acme/checkout-service",
  ref: "main",
};

let sidCounter = 0;
function freshSid(): string {
  sidCounter += 1;
  const tail = sidCounter.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${tail}`;
}

beforeEach(() => {
  process.env[GITHUB_SCAN_ENV_VAR] = "1";
  rateLimitAllowed.value = true;
  cloneRepository.mockReset();
  preflightRepository.mockReset();
  cleanup.mockClear();
  resolveHexagenBin.mockReset();
  resolveHexagenBin.mockReturnValue(null);
  execFileMock.mockClear();
  preflightRepository.mockResolvedValue({
    ok: true,
    sizeBytes: 1024,
    defaultBranch: "main",
  });
  cloneRepository.mockResolvedValue({ ok: true, durationMs: 12 });
});

afterEach(() => {
  delete process.env[GITHUB_SCAN_ENV_VAR];
});

/* ------------------------------------------------------------------ */
/* Kill switch (bounding requirement 9)                                */
/* ------------------------------------------------------------------ */

describe("BROWNFIELD_GITHUB_SCAN kill switch", () => {
  it("404s and does nothing when the flag is unset", async () => {
    delete process.env[GITHUB_SCAN_ENV_VAR];
    const response = await postJson(VALID_BODY, { sid: freshSid() });
    assert.equal(response.status, 404);
    assert.equal(preflightRepository.mock.calls.length, 0);
    assert.equal(cloneRepository.mock.calls.length, 0);
  });

  it("404s for a misspelled or falsy flag value", async () => {
    for (const value of ["", "0", "no", "enabled", "yes", "tru"]) {
      process.env[GITHUB_SCAN_ENV_VAR] = value;
      const response = await postJson(VALID_BODY, { sid: freshSid() });
      assert.equal(response.status, 404, `expected 404 for ${value}`);
    }
    assert.equal(cloneRepository.mock.calls.length, 0);
  });

  it("hides the endpoint from GET probes too", async () => {
    delete process.env[GITHUB_SCAN_ENV_VAR];
    assert.equal((await GET()).status, 404);
    process.env[GITHUB_SCAN_ENV_VAR] = "1";
    assert.equal((await GET()).status, 405);
  });

  it("is read at call time, not snapshotted at module load", async () => {
    // The module was imported with the flag unset at file scope; flipping it
    // in beforeEach must be enough to enable the route.
    const response = await postJson(VALID_BODY, { sid: freshSid() });
    assert.notEqual(response.status, 404);
  });
});

/* ------------------------------------------------------------------ */
/* Gate ordering                                                       */
/* ------------------------------------------------------------------ */

describe("gate ordering", () => {
  it("rejects a cross-origin request before any outbound call", async () => {
    const response = await postJson(VALID_BODY, {
      sid: freshSid(),
      origin: "https://evil.tld",
    });
    assert.equal(response.status, 403);
    assert.equal(preflightRepository.mock.calls.length, 0);
  });

  it("rate-limits before any outbound call", async () => {
    rateLimitAllowed.value = false;
    const response = await postJson(VALID_BODY, { sid: freshSid() });
    assert.equal(response.status, 429);
    assert.equal(preflightRepository.mock.calls.length, 0);
  });
});

/* ------------------------------------------------------------------ */
/* Reference validation (requirements 1 and 2)                         */
/* ------------------------------------------------------------------ */

describe("repository reference validation", () => {
  const hostile = [
    "https://evil.tld/acme/checkout",
    "https://evilgithub.com/acme/checkout",
    "https://github.com.evil.tld/acme/checkout",
    "https://user:pass@github.com/acme/checkout",
    "ssh://git@github.com/acme/checkout.git",
    "file:///etc/passwd",
    "git@github.com:acme/checkout.git",
    "--upload-pack=id/repo",
    "https://github.com/-evil/repo",
    "acme/../../etc",
  ];

  for (const repoUrl of hostile) {
    it(`refuses ${repoUrl} without any network call`, async () => {
      const response = await postJson(
        { ...VALID_BODY, repoUrl },
        { sid: freshSid() },
      );
      assert.equal(response.status, 400);
      const [frame] = await frames(response);
      assert.equal(frame.type, "error");
      assert.equal(frame.code, "clone_failed");
      assert.equal(preflightRepository.mock.calls.length, 0);
      assert.equal(cloneRepository.mock.calls.length, 0);
    });
  }

  it("refuses a hostile ref", async () => {
    const response = await postJson(
      { ...VALID_BODY, ref: "--upload-pack=id" },
      { sid: freshSid() },
    );
    assert.equal(response.status, 400);
    assert.equal(preflightRepository.mock.calls.length, 0);
  });

  it("requires a project name", async () => {
    const response = await postJson(
      { repoUrl: "acme/checkout" },
      { sid: freshSid() },
    );
    assert.equal(response.status, 400);
    const [frame] = await frames(response);
    assert.equal(frame.reason, "invalid-name");
  });

  it("passes only the PARSED reference downstream", async () => {
    await postJson(
      { ...VALID_BODY, repoUrl: "https://github.com/acme/checkout.git" },
      { sid: freshSid() },
    );
    assert.equal(preflightRepository.mock.calls.length, 1);
    assert.deepEqual(preflightRepository.mock.calls[0][0], {
      owner: "acme",
      repo: "checkout",
      ref: "main",
    });
  });
});

/* ------------------------------------------------------------------ */
/* Preflight -> quota ordering (requirements 3 and 10)                 */
/* ------------------------------------------------------------------ */

describe("preflight and quota", () => {
  it("emits repo_too_large without cloning when the preflight refuses", async () => {
    preflightRepository.mockResolvedValue({
      ok: false,
      code: "repo_too_large",
      detail: "preflight size 900000000 > 134217728",
    });
    const response = await postJson(VALID_BODY, { sid: freshSid() });
    assert.equal(response.status, 413);
    const [frame] = await frames(response);
    assert.equal(frame.code, "repo_too_large");
    assert.equal(cloneRepository.mock.calls.length, 0);
  });

  it("does not burn a scan credit on a preflight refusal", async () => {
    const sid = freshSid();
    preflightRepository.mockResolvedValue({
      ok: false,
      code: "repo_too_large",
      detail: "too big",
    });
    await postJson(VALID_BODY, { sid });
    const store = getQuotaStore();
    assert.equal(
      store.peek(`user:${sid}`, "scan").remaining,
      DEFAULT_USER_LIMITS.scan,
    );
  });

  it("charges exactly one scan for a run that reaches the clone", async () => {
    const sid = freshSid();
    const store = getQuotaStore();
    const before = store.peek(`user:${sid}`, "scan").remaining;
    const response = await postJson(VALID_BODY, { sid });
    await response.text();
    assert.equal(store.peek(`user:${sid}`, "scan").remaining, before - 1);
  });

  it("emits quota_exhausted once the daily budget is spent", async () => {
    const sid = freshSid();
    const store = getQuotaStore();
    for (let index = 0; index < DEFAULT_USER_LIMITS.scan; index += 1) {
      store.consume(`user:${sid}`, "scan");
    }
    const response = await postJson(VALID_BODY, { sid });
    assert.equal(response.status, 429);
    const [frame] = await frames(response);
    assert.equal(frame.code, "quota_exhausted");
    // The gate's own copy is reused, not rewritten by the route.
    assert.ok(String(frame.message).length > 0);
    assert.equal(preflightRepository.mock.calls.length, 0);
  });
});

/* ------------------------------------------------------------------ */
/* Streaming surface                                                   */
/* ------------------------------------------------------------------ */

describe("NDJSON stream", () => {
  it("streams clone progress with git's real byte counts only", async () => {
    cloneRepository.mockImplementation(
      async (input: {
        onProgress?: (progress: {
          line: string;
          receivedBytes: number | null;
        }) => void;
      }) => {
        input.onProgress?.({
          line: "remote: Enumerating objects: 2481, done.",
          receivedBytes: null,
        });
        input.onProgress?.({
          line: "Receiving objects: 100% (2481/2481), 18.40 MiB",
          receivedBytes: 19_293_798,
        });
        return { ok: true, durationMs: 1900 };
      },
    );

    const response = await postJson(VALID_BODY, { sid: freshSid() });
    const parsed = await frames(response);
    const chunks = parsed.filter((frame) => frame.type === "chunk");
    assert.equal(chunks.length, 2);
    // No byte figure -> the field is ABSENT. It is never zero-filled or
    // derived from a percentage.
    assert.equal("receivedBytes" in chunks[0], false);
    assert.equal(chunks[1].receivedBytes, 19_293_798);
    // Every frame carries the correlation id (F-36).
    assert.ok(parsed.every((frame) => typeof frame.runId === "string"));
    const runIds = new Set(parsed.map((frame) => frame.runId));
    assert.equal(runIds.size, 1);
  });

  it("makes a failed clone terminal: an error frame and no artifacts", async () => {
    cloneRepository.mockResolvedValue({
      ok: false,
      code: "clone_failed",
      detail: "git exited 128 for /tmp/hexagen-clone-abc/repo",
    });

    const response = await postJson(VALID_BODY, { sid: freshSid() });
    // Headers are already sent, so the stream carries the failure, not a status.
    assert.equal(response.status, 200);
    const parsed = await frames(response);
    const last = parsed[parsed.length - 1];
    assert.equal(last.type, "error");
    assert.equal(last.code, "clone_failed");
    assert.equal(
      parsed.some((frame) => frame.type === "done"),
      false,
    );
    assert.equal(
      parsed.some((frame) => frame.stage === 1),
      false,
      "the scan stage must never start after a failed clone",
    );
  });

  it("never leaks a path, a URL or git's stderr into the client payload", async () => {
    cloneRepository.mockResolvedValue({
      ok: false,
      code: "clone_failed",
      detail:
        "fatal: unable to access 'https://github.com/acme/x.git': " +
        "/tmp/hexagen-clone-abc/repo; internal.host",
    });
    const response = await postJson(VALID_BODY, { sid: freshSid() });
    const body = JSON.stringify(await frames(response));
    for (const secret of [
      "/tmp/",
      "hexagen-clone",
      "internal.host",
      "fatal:",
      "detail",
    ]) {
      assert.equal(
        body.includes(secret),
        false,
        `client payload must not contain ${secret}`,
      );
    }
  });

  it("surfaces a timeout with the timeout code, not a generic failure", async () => {
    cloneRepository.mockResolvedValue({
      ok: false,
      code: "timeout",
      detail: "clone exceeded 60000ms",
    });
    const response = await postJson(VALID_BODY, { sid: freshSid() });
    const parsed = await frames(response);
    assert.equal(parsed[parsed.length - 1].code, "timeout");
  });

  it("emits scan_could_not_run when the hexagen binary is absent", async () => {
    resolveHexagenBin.mockReturnValue(null);
    const response = await postJson(VALID_BODY, { sid: freshSid() });
    const parsed = await frames(response);
    const last = parsed[parsed.length - 1];
    assert.equal(last.type, "error");
    assert.equal(last.code, "scan_could_not_run");
    // The clone stage DID complete, so its stage-complete is honest.
    assert.ok(
      parsed.some(
        (frame) => frame.type === "stage-complete" && frame.stage === 0,
      ),
    );
  });

  it("prepares the clone and starts the CLI in a fixed environment", async () => {
    resolveHexagenBin.mockReturnValue("/opt/hexagen/bin/hexagen");
    execFileMock.mockClear();
    removeInstalledPackages.mockClear();

    await frames(await postJson(VALID_BODY, { sid: freshSid() }));

    const repoDir = "/tmp/hexagen-clone-test/repo";
    assert.deepEqual(removeInstalledPackages.mock.calls, [[repoDir]]);
    assert.equal(execFileMock.mock.calls.length, 1);
    const options = execFileMock.mock.calls[0]![2] as { env: unknown };
    assert.deepEqual(options.env, scanChildEnv(repoDir));
    assert.ok(
      removeInstalledPackages.mock.invocationCallOrder[0]! <
        execFileMock.mock.invocationCallOrder[0]!,
    );
  });

  it("does not start the CLI when the clone cannot be prepared", async () => {
    resolveHexagenBin.mockReturnValue("/opt/hexagen/bin/hexagen");
    execFileMock.mockClear();
    removeInstalledPackages.mockRejectedValueOnce(new Error("EACCES"));

    const parsed = await frames(
      await postJson(VALID_BODY, { sid: freshSid() }),
    );

    const last = parsed[parsed.length - 1];
    assert.equal(last.type, "error");
    assert.equal(last.code, "scan_could_not_run");
    assert.equal(execFileMock.mock.calls.length, 0);
  });

  it("ends in an error when the CLI's result cannot be read", async () => {
    resolveHexagenBin.mockReturnValue("/opt/hexagen/bin/hexagen");
    execFileMock.mockImplementationOnce((_file, _args, _options, callback) =>
      callback(
        Object.assign(new Error("exit 1"), {
          code: 1,
          stdout: `${JSON.stringify({ schemaVersion: "9.0.0" })}\n`,
        }),
        "",
        "",
      ),
    );

    const parsed = await frames(
      await postJson(VALID_BODY, { sid: freshSid() }),
    );

    const last = parsed[parsed.length - 1];
    assert.equal(last.type, "error");
    assert.equal(last.code, "scan_could_not_run");
    assert.equal(
      parsed.some((frame) => frame.type === "done"),
      false,
    );
  });

  describe("the findings list", () => {
    const REPO_DIR = "/tmp/hexagen-clone-test/repo";
    const FINDING = {
      rule: "in-port-unknown",
      file: "packages/orders/src/application/ports/in/orders.ts",
      specifier: "Orders.place",
      message: `must use a typed contract (${REPO_DIR}/packages/orders/src/application/ports/in/orders.ts)`,
    };
    const NO_ENTRIES = { fresh: [], baselined: [], stale: [], expired: [] };

    /** Runs the route over a CLI that prints `envelope` and exits 1. */
    async function scanWith(envelope: Record<string, unknown>) {
      resolveHexagenBin.mockReturnValue("/opt/hexagen/bin/hexagen");
      execFileMock.mockImplementationOnce((_file, _args, _options, callback) =>
        callback(
          Object.assign(new Error("exit 1"), {
            code: 1,
            stdout: `next steps\n${JSON.stringify({
              schemaVersion: "1.0.0",
              reportMarkdown: "# report",
              ...envelope,
            })}\n`,
          }),
          "",
          "",
        ),
      );
      const parsed = await frames(
        await postJson(VALID_BODY, { sid: freshSid() }),
      );
      const last = parsed[parsed.length - 1];
      assert.equal(last.type, "done");
      // Whatever the CLI printed, the page accepts the frame.
      assert.equal(isProjectScanResponse(last.result), true);
      return last.result as ProjectScanResponse;
    }

    it("reaches the page with every bucket, and nothing beside it", async () => {
      const suppressed = {
        rule: "cross-context-import",
        file: "packages/billing/src/app.ts",
        specifier: "@acme/shipping",
        message: "",
        reason: "legacy coupling",
        expires: "2026-12-31",
      };
      const { findings } = await scanWith({
        findings: {
          collected: true,
          fresh: [{ ...FINDING, note: "not in the contract" }],
          baselined: [suppressed],
          stale: [suppressed],
          expired: [suppressed],
          introduced: [FINDING],
        },
      });

      assert.deepEqual(findings, {
        collected: true,
        fresh: [
          {
            ...FINDING,
            message:
              "must use a typed contract (packages/orders/src/application/ports/in/orders.ts)",
          },
        ],
        baselined: [suppressed],
        stale: [suppressed],
        expired: [suppressed],
      });
    });

    it("says in its own words that the CLI collected nothing", async () => {
      const result = await scanWith({
        findings: {
          collected: false,
          failureReason: "failed to start: spawn /opt/hexagen/lint ENOENT",
          ...NO_ENTRIES,
        },
      });

      assert.equal(result.findings?.collected, false);
      assert.match(
        result.findings?.failureReason ?? "",
        /did not finish with a findings list/,
      );
      assert.equal(JSON.stringify(result).includes("/opt/"), false);
    });

    it("keeps a missing list missing, never zero findings", async () => {
      assert.equal((await scanWith({})).findings, null);
    });

    it("finishes the scan when one entry is malformed", async () => {
      const result = await scanWith({
        findings: {
          collected: true,
          ...NO_ENTRIES,
          fresh: [FINDING, { ...FINDING, message: { text: "x" } }],
        },
      });
      assert.equal(result.verdict, "violations");
      assert.equal(result.findings?.collected, false);
    });

    it("names the project folder in every text, not the working folder", async () => {
      const lint = `${resolveInstallationRoot()}/node_modules/.bin/hexagen-lint`;
      // The limit falls inside the second mention of the folder.
      const filler = "R".repeat(MAX_SCAN_REPORT_CHARS - 55);
      const result = await scanWith({
        layout: `# ${REPO_DIR}/package.json\n`,
        reportMarkdown: `Workspace: ${REPO_DIR}\n${filler} ${REPO_DIR}`,
        error: `Command failed: ${lint}`,
        findings: {
          collected: true,
          ...NO_ENTRIES,
          fresh: [{ ...FINDING, message: `read by ${lint}` }],
        },
      });

      assert.equal(result.layoutExcerpt, "# ./package.json\n");
      assert.equal(result.reportMarkdown, `Workspace: .\n${filler} .`);
      assert.equal(
        result.errorMessage,
        "Command failed: ./node_modules/.bin/hexagen-lint",
      );
      const sent = JSON.stringify(result);
      assert.equal(sent.includes("hexagen-clone"), false);
      assert.equal(sent.includes("/tmp"), false);
      assert.equal(sent.includes(resolveInstallationRoot()), false);
    });

    it("says whether the layout was cut", async () => {
      const whole = await scanWith({ layout: "contexts: {}\n" });
      assert.equal(whole.layoutTooLarge, false);

      const cut = await scanWith({
        layout: "x".repeat(MAX_SCAN_LAYOUT_EXCERPT_CHARS + 1),
      });
      assert.equal(cut.layoutTooLarge, true);
      assert.deepEqual(readDetectedPackages(cut.layoutExcerpt).packages, []);
      assert.notEqual(validateLayoutRows([]).blockingReason, null);
    });
  });

  it("only ever emits codes from the F-35 set", async () => {
    const allowed = new Set([
      "clone_failed",
      "repo_too_large",
      "quota_exhausted",
      "scan_could_not_run",
      "timeout",
    ]);
    for (const code of ["clone_failed", "repo_too_large", "timeout"]) {
      cloneRepository.mockResolvedValue({ ok: false, code, detail: "x" });
      const response = await postJson(VALID_BODY, { sid: freshSid() });
      for (const frame of await frames(response)) {
        if (frame.type !== "error") continue;
        assert.ok(
          allowed.has(String(frame.code)),
          `unexpected code ${String(frame.code)}`,
        );
      }
    }
  });
});

/* ------------------------------------------------------------------ */
/* Cleanup (requirement 6)                                             */
/* ------------------------------------------------------------------ */

describe("workspace cleanup", () => {
  it("removes the workspace after a successful run", async () => {
    const response = await postJson(VALID_BODY, { sid: freshSid() });
    await response.text();
    assert.equal(cleanup.mock.calls.length, 1);
  });

  it("removes the workspace after a failed clone", async () => {
    cloneRepository.mockResolvedValue({
      ok: false,
      code: "clone_failed",
      detail: "x",
    });
    const response = await postJson(VALID_BODY, { sid: freshSid() });
    await response.text();
    assert.equal(cleanup.mock.calls.length, 1);
  });

  it("removes the workspace after an unexpected throw", async () => {
    cloneRepository.mockRejectedValue(new Error("boom"));
    const response = await postJson(VALID_BODY, { sid: freshSid() });
    const parsed = await frames(response);
    assert.equal(parsed[parsed.length - 1].code, "scan_could_not_run");
    assert.equal(cleanup.mock.calls.length, 1);
  });

  it("removes the workspace when the consumer cancels mid-stream", async () => {
    cloneRepository.mockImplementation(
      async (input: { signal?: AbortSignal }) => {
        await new Promise((resolve) => {
          if (input.signal?.aborted) {
            resolve(null);
            return;
          }
          input.signal?.addEventListener("abort", () => resolve(null), {
            once: true,
          });
        });
        return { ok: false, code: "clone_failed", detail: "aborted" };
      },
    );

    const response = await postJson(VALID_BODY, { sid: freshSid() });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("expected a streaming body");
    await reader.cancel();
    // Give the stream's cancel() -> abort -> finally chain a turn to run.
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(cleanup.mock.calls.length, 1);
  });
});
