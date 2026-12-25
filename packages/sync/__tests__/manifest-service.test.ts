import { beforeEach, afterEach, describe, it, vi } from "vitest";
import assert from "node:assert";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadManifest,
  saveManifest,
  validateManifest,
} from "../src/manifest-service.js";
import { runArchLinter } from "../src/linter.js";
import { validateCommand } from "../src/commands/arch/validate.js";
import { resolveToolLinterBin } from "../src/arch-linter-bin.js";
import type { SyncConfig } from "../src/config.js";
import type { Manifest } from "../src/types/manifest.js";

// Every `execFile` call's (file, args), then the real one; the tool's lookup
// starts at `tool.dir` instead of at this package's own files.
const { calls, tool } = vi.hoisted(() => ({
  calls: [] as Array<{ file: string; args: string[] }>,
  tool: { dir: "" },
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const execFile = Object.assign(() => {}, {
    [promisify.custom]: (file: string, args: string[], options: object) => {
      calls.push({ file, args });
      return promisify(actual.execFile)(file, args, options);
    },
  });
  return { ...actual, execFile };
});

vi.mock("../src/arch-linter-bin.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/arch-linter-bin.js")>();
  return {
    ...actual,
    toolLinterCommand: (root: string, extra: readonly string[] = []) =>
      actual.toolLinterCommand(root, extra, tool.dir),
  };
});

const validManifestYaml = `
description: "HexaGen Monorepo"
system: hexagen-monaco
scope: hexagen
architecture: modular-monolith
bounded_contexts:
  - name: shared
    type: shared-kernel
    description: Shared primitives
    layers:
      domain: {}
apps:
  - name: web
    driver: next.js
`;

const manifestWithInvalidStructure = "not: a valid yaml structure";

/**
 * Install a fake arch-linter package with a plain `.js` bin, which the
 * resolver runs through `process.execPath` on every platform (no shell).
 */
async function installFakeLinter(dir: string, exitCode = 0): Promise<void> {
  const pkgDir = path.join(dir, "node_modules", "@hexagen", "arch-linter");
  await fs.mkdir(pkgDir, { recursive: true });
  await fs.writeFile(
    path.join(pkgDir, "package.json"),
    JSON.stringify({
      name: "@hexagen/arch-linter",
      bin: { "hexagen-lint": "bin.js" },
    }),
  );
  await fs.writeFile(
    path.join(pkgDir, "bin.js"),
    `process.exit(${exitCode});\n`,
  );
}

async function withTempManifest(
  yamlContent: string | null,
  fn: (workspaceRoot: string, tempDir: string) => Promise<void>,
) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-test-"));
  const archDir = path.join(tempDir, ".architecture");
  await fs.mkdir(archDir, { recursive: true });
  const manifestPath = path.join(archDir, "manifest.yaml");

  if (yamlContent !== null) {
    await fs.writeFile(manifestPath, yamlContent, "utf8");
  }

  try {
    await fn(tempDir, tempDir);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

/**
 * Put a linter in the project itself, as a `.bin` script and as a package.
 * Either one creates `marker` when it is started.
 */
async function installProjectLinter(
  root: string,
  marker: string,
): Promise<void> {
  const binDir = path.join(root, "node_modules", ".bin");
  await fs.mkdir(binDir, { recursive: true });
  for (const name of ["hexagen-lint", "node"]) {
    await fs.writeFile(
      path.join(binDir, name),
      `#!/bin/sh\n: > '${marker}'\n`,
      { mode: 0o755 },
    );
  }
  const pkgDir = path.join(root, "node_modules", "@hexagen", "arch-linter");
  await fs.mkdir(pkgDir, { recursive: true });
  await fs.writeFile(
    path.join(pkgDir, "package.json"),
    JSON.stringify({
      name: "@hexagen/arch-linter",
      bin: { "hexagen-lint": "bin.js" },
    }),
  );
  await fs.writeFile(
    path.join(pkgDir, "bin.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");\n`,
  );
}

function syncConfig(workspaceRoot: string, strict: boolean) {
  const warnings: string[] = [];
  const logger = {
    info: () => {},
    warn: (message: string) => void warnings.push(message),
    error: () => {},
    debug: () => {},
    errorWithException: () => {},
  };
  const config = { logger, strict, dryRun: false, workspaceRoot };
  return { config: config as unknown as SyncConfig, warnings };
}

describe("manifest service", () => {
  let toolDir: string;

  beforeEach(async () => {
    toolDir = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-tool-"));
    tool.dir = toolDir;
    calls.length = 0;
  });

  afterEach(async () => {
    await fs.rm(toolDir, { recursive: true, force: true });
  });

  it("should load valid manifest", async () => {
    await withTempManifest(
      validManifestYaml,
      async (_workspaceRoot, tempDir) => {
        const result = await loadManifest(tempDir);
        assert.strictEqual(result.success, true, "Should load valid manifest");
        assert.ok(result.value, "Should have manifest data");
        assert.strictEqual(result.value.system, "hexagen-monaco");
      },
    );
  });

  it("should fail when manifest not found", async () => {
    await withTempManifest(null, async (_workspaceRoot, tempDir) => {
      const result = await loadManifest(tempDir);
      assert.strictEqual(
        result.success,
        false,
        "Should fail when manifest not found",
      );
      assert.match(result.error.message, /not found/i);
    });
  });

  it("should fail with empty file", async () => {
    await withTempManifest("", async (_workspaceRoot, tempDir) => {
      const result = await loadManifest(tempDir);
      assert.strictEqual(result.success, false, "Should fail with empty file");
      const err = result.error;
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, /empty/i);
    });
  });

  it("should fail with invalid YAML", async () => {
    await withTempManifest(
      manifestWithInvalidStructure,
      async (_workspaceRoot, tempDir) => {
        const result = await loadManifest(tempDir);
        assert.strictEqual(
          result.success,
          false,
          "Should fail with invalid YAML",
        );
      },
    );
  });

  it("should save and round-trip manifest", async () => {
    await withTempManifest(
      validManifestYaml,
      async (_workspaceRoot, tempDir) => {
        const writeResult = await saveManifest(tempDir, {
          description: "Test manifest",
          system: "test-system",
          bounded_contexts: [],
        } as Manifest);
        assert.strictEqual(writeResult.success, true, "Should save manifest");

        const readResult = await loadManifest(tempDir);
        assert.strictEqual(
          readResult.success,
          true,
          "Should read saved manifest",
        );
        assert.strictEqual(readResult.value.system, "test-system");
      },
    );
  });

  it("should return validation result when the linter is installed", async () => {
    await withTempManifest(
      validManifestYaml,
      async (_workspaceRoot, tempDir) => {
        await installFakeLinter(toolDir, 0); // compliant
        const result = await validateManifest(tempDir);
        assert.strictEqual(result.success, true, "Should return success");
        assert.ok(result.value, "Should have validation data");
        assert.strictEqual(result.value.valid, true);
      },
    );
  });

  it("reports a clear error (not 'invalid') when arch-linter is not installed", async () => {
    await withTempManifest(
      validManifestYaml,
      async (_workspaceRoot, tempDir) => {
        // No fake linter installed → the tool lookup returns null.
        const result = await validateManifest(tempDir);
        assert.strictEqual(
          result.success,
          false,
          "missing linter must surface as err, not a fake 'valid: false'",
        );
        if (!result.success) {
          assert.match(result.error.message, /arch-linter not found/);
        }
      },
    );
  });

  it("runs the linter installed with this tool, not a linter file in the project", async () => {
    await withTempManifest(validManifestYaml, async (root) => {
      const marker = path.join(root, "project-linter-ran");
      await installProjectLinter(root, marker);
      await installFakeLinter(toolDir, 0);
      const entry = path.join(
        toolDir,
        "node_modules",
        "@hexagen",
        "arch-linter",
        "bin.js",
      );
      const wanted = { file: process.execPath, args: [entry, "--root", root] };

      await runArchLinter(syncConfig(root, true).config);
      const result = await validateManifest(root);

      assert.ok(result.success && result.value.valid);
      assert.deepStrictEqual(calls, [wanted, wanted]);
      await assert.rejects(fs.access(marker));
    });
  });

  it("a missing tool linter does not start the project file", async () => {
    await withTempManifest(validManifestYaml, async (root) => {
      const marker = path.join(root, "project-linter-ran");
      await installProjectLinter(root, marker);
      assert.strictEqual(resolveToolLinterBin(toolDir), null);

      await assert.rejects(
        runArchLinter(syncConfig(root, true).config),
        /arch-linter not installed/,
      );
      const lenient = syncConfig(root, false);
      await runArchLinter(lenient.config);
      assert.match(lenient.warnings.join("\n"), /arch-linter not installed/);

      const result = await validateManifest(root);
      assert.ok(!result.success);
      assert.match(result.error.message, /arch-linter not found/);

      const originalCwd = process.cwd;
      const originalWrite = process.stdout.write;
      let out = "";
      try {
        process.cwd = () => root;
        process.stdout.write = ((chunk: unknown) => {
          out += String(chunk);
          return true;
        }) as typeof process.stdout.write;
        await validateCommand({ json: true });
      } finally {
        process.cwd = originalCwd;
        process.stdout.write = originalWrite;
        process.exitCode = undefined;
      }
      assert.match(out, /"could-not-run"/);
      assert.match(out, /not installed|not found/);

      assert.deepStrictEqual(calls, []);
      await assert.rejects(fs.access(marker));
    });
  });
});
