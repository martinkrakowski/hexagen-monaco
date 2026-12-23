import { describe, it, vi, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";

// The routes are switched off in the app; these suites cover what they do when on.
vi.mock("@/lib/architecture-edit", () => ({ ARCHITECTURE_EDIT_ENABLED: true }));
// Mock the composition root and logger; the route logic (path anchoring,
// restore → rollback flow) runs for real.
vi.mock("@/lib/wire.server", async () => {
  // Re-export the REAL MonorepoRootNotFoundError (not a stand-in) so the 500-vs-400
  // tests exercise the genuine production error type — its real prototype and
  // .name. Route and test both import it from this one mocked module, so identity
  // already lines up; using the real class keeps the assertion faithful to prod
  // rather than merely internally consistent with a look-alike.
  const { MonorepoRootNotFoundError } = await vi.importActual<
    typeof import("@/lib/monorepo-root")
  >("@/lib/monorepo-root");
  return {
    getTransactionManager: vi.fn(),
    getManifestMutation: vi.fn(),
    findMonorepoRoot: vi.fn(),
    MonorepoRootNotFoundError,
  };
});
vi.mock("@/lib/wire.shared", () => ({
  createWebLogger: () => ({ info: vi.fn(), errorWithException: vi.fn() }),
}));

import { POST } from "../route";
import {
  getTransactionManager,
  getManifestMutation,
  findMonorepoRoot,
  MonorepoRootNotFoundError,
} from "@/lib/wire.server";

function post(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/architecture/modify/reject", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/architecture/modify/reject", () => {
  const rollback = vi.fn();
  const commit = vi.fn();
  const restoreFromGit = vi.fn();

  beforeEach(() => {
    rollback.mockReset();
    commit.mockReset();
    restoreFromGit.mockReset();

    vi.mocked(findMonorepoRoot).mockReturnValue("/fake/repo");
    // Simulate prod cwd ≠ monorepo root.
    vi.spyOn(process, "cwd").mockReturnValue("/fake/repo/apps/web");

    // `rollback()` returns the ROLLED-BACK transaction, as the port requires —
    // returning nothing means "not rolled back" (already terminal), which the
    // saga now reports as a 409 instead of a success.
    rollback.mockReturnValue({
      id: "tx-1",
      status: "rolled_back",
      metadata: {},
    });
    vi.mocked(getTransactionManager).mockReturnValue({
      get: () => ({ status: "speculative", metadata: { patches: [] } }),
      rollback,
      commit,
    } as never);

    vi.mocked(getManifestMutation).mockReturnValue({
      restoreFromGit,
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("restores against the monorepo-root anchor", async () => {
    restoreFromGit.mockResolvedValue({ success: true, value: undefined });

    await POST(post({ transactionId: "tx-1", reason: "nope" }));

    assert.equal(restoreFromGit.mock.calls.length, 1);
    assert.equal(
      restoreFromGit.mock.calls[0][0],
      "/fake/repo/.architecture/manifest.yaml",
    );
  });

  it("reaches transactionManager.rollback even when git restore fails", async () => {
    restoreFromGit.mockResolvedValue({
      success: false,
      error: new Error("git boom"),
    });

    const res = await POST(post({ transactionId: "tx-1", reason: "nope" }));

    assert.equal(rollback.mock.calls.length, 1);
    assert.equal(rollback.mock.calls[0][0], "tx-1");
    assert.equal(res.status, 500);
  });

  it("returns 500 (not 400) when the monorepo-root/manifest anchor is missing", async () => {
    // A missing on-disk anchor is a server packaging/config failure; mapping it
    // to 400 would hide it from 5xx monitoring and blame the caller.
    vi.mocked(findMonorepoRoot).mockImplementation(() => {
      throw new MonorepoRootNotFoundError(
        "Could not locate monorepo root from /x. No .architecture/manifest.yaml found.",
      );
    });

    const res = await POST(post({ transactionId: "tx-1", reason: "nope" }));

    assert.equal(res.status, 500);
    // The rethrow lands in the outer catch, which is ALSO a 500 catch-all — so a
    // bare status check can't tell the intended MonorepoRootNotFoundError rethrow
    // from an incidental failure. Pin the branch AND the wire contract: the outer
    // catch must map the anchor error to the stable client-safe message — NOT
    // err.message, whose text embeds the server's `from`/process.cwd() filesystem
    // path. Returning that raw message (the pre-fix behavior) would disclose the
    // server layout to the client (CWE-209 — independent of CORS). The git
    // restore/rollback must never have run (short-circuited at path validation).
    const body = await res.json();
    assert.equal(body.error, "Monorepo root not found");
    assert.doesNotMatch(body.error, /Could not locate|manifest\.yaml|\/x/);
    assert.equal(restoreFromGit.mock.calls.length, 0);
    assert.equal(rollback.mock.calls.length, 0);
  });

  it("does not report a rollback that the manager refused", async () => {
    // `rollback()` returning null means "not rolled back" — already terminal,
    // i.e. a concurrent accept committed it after our `speculative` check. The
    // pre-fix saga fell back to the transaction read at the top and answered
    // HTTP 200 `status:"rolled_back"` for a transaction that is committed, and
    // restored the manifest out from under the winning accept.
    let first = true;
    vi.mocked(getTransactionManager).mockReturnValue({
      get: () => {
        const status = first ? "speculative" : "committed";
        first = false;
        return { id: "tx-1", status, metadata: {} };
      },
      rollback,
      commit,
    } as never);
    rollback.mockReturnValue(null);

    const res = await POST(post({ transactionId: "tx-1", reason: "nope" }));
    const body = await res.json();

    assert.equal(body.success, false);
    assert.notEqual(body.status, "rolled_back");
    assert.equal(res.status, 409);
    assert.match(body.error, /committed/);
    assert.equal(restoreFromGit.mock.calls.length, 0);
  });

  it("still returns 400 for a path-traversal manifestPath (client input error)", async () => {
    const res = await POST(
      post({
        transactionId: "tx-1",
        manifestPath: "../../etc/passwd",
        reason: "nope",
      }),
    );

    assert.equal(res.status, 400);
  });
});
