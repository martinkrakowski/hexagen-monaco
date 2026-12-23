/**
 * The BUILT `hexagen scan`, as the CLI and the web app start it, runs the linter
 * installed with the CLI.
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

describe("hexagen scan linter", () => {
  it("runs the CLI's linter for a folder with its own install", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-scan-"));
    try {
      const marker = path.join(root, "ran");
      const script = `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x");
`;
      await fs.writeFile(
        path.join(root, "package.json"),
        JSON.stringify({ name: "target", private: true }),
      );
      await fs.writeFile(
        path.join(root, "tsconfig.json"),
        JSON.stringify({ include: ["src/**/*.ts"] }),
      );
      await fs.mkdir(path.join(root, "src"));
      await fs.writeFile(
        path.join(root, "src", "index.ts"),
        "export const a = 1;\n",
      );
      const modules = path.join(root, "node_modules");
      await fs.mkdir(path.join(modules, ".bin"), { recursive: true });
      await fs.writeFile(path.join(modules, ".bin", "hexagen-lint"), script, {
        mode: 0o755,
      });
      const pkg = path.join(modules, "@hexagen-monaco", "arch-linter");
      await fs.mkdir(pkg, { recursive: true });
      await fs.writeFile(
        path.join(pkg, "package.json"),
        JSON.stringify({ bin: { "hexagen-lint": "cli.js" } }),
      );
      await fs.writeFile(path.join(pkg, "cli.js"), script);

      const run = spawnSync(
        process.execPath,
        [CLI, "scan", "--yes", "--root", root],
        { cwd: root, encoding: "utf8", timeout: 120_000 },
      );

      const envelope = JSON.parse(
        run.stdout
          .split("\n")
          .filter((line) => line.startsWith("{"))
          .at(-1) ?? "{}",
      );
      expect(envelope.findings?.collected).toBe(true);
      await expect(fs.stat(marker)).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});
