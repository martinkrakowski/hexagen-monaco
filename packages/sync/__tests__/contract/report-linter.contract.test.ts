/**
 * The BUILT `hexagen report` runs the linter installed with the CLI.
 */
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const CLI = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../dist/cli.js",
);

const MANIFEST = `system: acme-app
scope: acme
architecture: modular-monolith
bounded_contexts:
  - name: shared
    type: shared-kernel
    layers:
      domain: {}
  - name: billing
    type: core
    layers:
      domain: {}
`;

describe("hexagen report linter", () => {
  it("lists what the CLI's linter finds in a folder with its own install", async () => {
    // The space in the folder name is part of the case.
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen report "));
    try {
      const marker = path.join(root, "ran");
      const script = `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x");
`;
      const write = async (file: string, body: string, mode?: number) => {
        const target = path.join(root, file);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, body, { mode });
      };
      await write(".architecture/manifest.yaml", MANIFEST);
      await write(
        "package.json",
        JSON.stringify({ name: "target", private: true }),
      );
      await write(
        "tsconfig.base.json",
        JSON.stringify({ include: ["packages/*/src/**/*.ts"] }),
      );
      await write(
        "packages/billing/src/domain/violator.ts",
        `import { whatever } from "@acme/orders";\nexport const x = whatever;\n`,
      );
      await write("node_modules/.bin/hexagen-lint", script, 0o755);
      await write(
        "node_modules/@hexagen-monaco/arch-linter/package.json",
        JSON.stringify({ bin: { "hexagen-lint": "cli.js" } }),
      );
      await write("node_modules/@hexagen-monaco/arch-linter/cli.js", script);

      const run = spawnSync(process.execPath, [CLI, "report"], {
        cwd: root,
        encoding: "utf8",
        timeout: 120_000,
      });

      expect(run.status, run.stderr).toBe(0);
      const markdown = await fs.readFile(
        path.join(root, "hexagen-report.md"),
        "utf8",
      );
      expect(markdown).toContain("`packages/billing/src/domain/violator.ts`");
      await expect(fs.stat(marker)).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});
