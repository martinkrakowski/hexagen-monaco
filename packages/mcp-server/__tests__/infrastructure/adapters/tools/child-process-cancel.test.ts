// A cancelled request ends the child process of the tool. The stand-ins for
// the linter and `git` on PATH are real processes that do not end by themselves.
import { describe, it, beforeEach, afterEach, vi } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AuditBoundariesToolUseCase } from "../../../../src/application/use-cases/audit-boundaries-tool.use-case.js";
import { DiffManifestToolUseCase } from "../../../../src/application/use-cases/diff-manifest-tool.use-case.js";
import { LinterAdapter } from "../../../../src/infrastructure/adapters/linter.adapter.js";
import { ManifestDiffAdapter } from "../../../../src/infrastructure/adapters/manifest-diff.adapter.js";
import type { MCPServerAdapterDependencies } from "../../../../src/infrastructure/adapters/mcp-server.types.js";
import { SyncEngineAdapter } from "../../../../src/infrastructure/adapters/sync-engine.adapter.js";
import { auditBoundariesTool } from "../../../../src/infrastructure/adapters/tools/audit-boundaries.js";
import { diffManifestTool } from "../../../../src/infrastructure/adapters/tools/diff-manifest.js";

// The installed linter is stood in by `linter` on PATH.
vi.mock("@hexagen/sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hexagen/sync")>()),
  toolLinterCommand: () => ({ file: "linter", args: [] }),
}));

/** Writes its own id, then becomes `sleep`, which keeps that id. */
const STALLING = `#!/bin/sh
echo $$ > "$STAND_IN_PID.tmp" && mv "$STAND_IN_PID.tmp" "$STAND_IN_PID"
exec sleep 20
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const failure = (text: string) => ({
  isError: true,
  content: [{ type: "text", text }],
});

function dependencies(root: string): MCPServerAdapterDependencies {
  return {
    auditBoundariesToolUseCase: new AuditBoundariesToolUseCase(
      new LinterAdapter(new SyncEngineAdapter(root)),
    ),
    diffManifestToolUseCase: new DiffManifestToolUseCase(
      new ManifestDiffAdapter(root),
    ),
  } as unknown as MCPServerAdapterDependencies;
}

const TOOLS = [
  { tool: auditBoundariesTool, command: "linter" },
  { tool: diffManifestTool, command: "git" },
];

describe.skipIf(process.platform === "win32")(
  "cancel of a tool that runs a child process",
  () => {
    let root: string;
    let pidFile: string;

    beforeEach(() => {
      root = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "mcp-cancel-")),
      );
      pidFile = path.join(root, "pid");
      fs.mkdirSync(path.join(root, ".architecture"));
      fs.writeFileSync(
        path.join(root, ".architecture/manifest.yaml"),
        "bounded_contexts: []\n",
      );
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, "utf8"));
        if (alive(pid)) process.kill(pid, "SIGKILL");
      }
      fs.rmSync(root, { recursive: true, force: true });
    });

    function standIn(command: string) {
      fs.writeFileSync(path.join(root, command), STALLING, { mode: 0o755 });
      vi.stubEnv("PATH", `${root}${path.delimiter}${process.env.PATH}`);
      vi.stubEnv("STAND_IN_PID", pidFile);
    }

    for (const { tool, command } of TOOLS) {
      // The SDK client sends a reason with its cancel.
      it(`${tool.name} ends ${command}`, async () => {
        standIn(command);
        const controller = new AbortController();

        const answer = tool.handler({}, dependencies(root), controller.signal);
        await vi.waitFor(() => assert.ok(fs.existsSync(pidFile)), 15_000);
        const pid = Number(fs.readFileSync(pidFile, "utf8"));
        assert.ok(alive(pid));
        controller.abort("Error: stop");

        assert.deepStrictEqual(
          await answer,
          failure("The operation was aborted"),
        );
        await vi.waitFor(() => assert.ok(!alive(pid)), 15_000);
      });

      it(`${tool.name} starts no ${command} for a cancelled request`, async () => {
        standIn(command);

        const answer = await tool.handler(
          {},
          dependencies(root),
          AbortSignal.abort(),
        );

        assert.deepStrictEqual(answer, failure("Request aborted"));
        // A started stand-in would have written its id by now.
        await new Promise((done) => setTimeout(done, 300));
        assert.ok(!fs.existsSync(pidFile));
      });
    }

    it("compares the manifest with the committed one", async () => {
      // An inherited `GIT_DIR` and the like would point `git` elsewhere.
      for (const key of Object.keys(process.env)) {
        if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
      }
      const git = (...args: string[]) =>
        execFileSync(
          "git",
          ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
          { cwd: root, stdio: "ignore" },
        );
      git("init");
      git("add", ".architecture");
      git("-c", "commit.gpgsign=false", "commit", "-m", "base");
      fs.writeFileSync(
        path.join(root, ".architecture/manifest.yaml"),
        "bounded_contexts:\n  - name: billing\n",
      );

      const answer = await diffManifestTool.handler(
        {},
        dependencies(root),
        new AbortController().signal,
      );

      assert.strictEqual(answer.isError, undefined);
      assert.match(answer.content[0]!.text, /billing/);
    });
  },
);
