import { describe, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  archLinterExecFromBin,
  resolveArchLinterExec,
  resolveArchLinterBin,
  resolveToolLinterBin,
  toolLinterCommand,
} from "../src/arch-linter-bin.js";

const BIN = process.platform === "win32" ? "hexagen-lint.cmd" : "hexagen-lint";

/**
 * Writes a node_modules-installed arch-linter package whose `bin` field points
 * at `target`. The target path is deliberately arbitrary: resolution must follow
 * whatever the package declares, never a hard-coded `dist/…` layout.
 */
async function installPackage(
  root: string,
  pkgName: string,
  {
    built,
    target = "dist/somewhere/entry.js",
  }: { built: boolean; target?: string },
): Promise<string> {
  const pkgDir = path.join(root, "node_modules", ...pkgName.split("/"));
  await fs.mkdir(pkgDir, { recursive: true });
  await fs.writeFile(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: pkgName, bin: { "hexagen-lint": target } }),
  );
  const binTarget = path.join(pkgDir, target);
  if (built) {
    await fs.mkdir(path.dirname(binTarget), { recursive: true });
    await fs.writeFile(binTarget, "");
  }
  return binTarget;
}

describe("resolveArchLinterBin", () => {
  it("walks up to a node_modules/.bin in a parent directory", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "arch-bin-"));
    try {
      const binDir = path.join(root, "node_modules", ".bin");
      await fs.mkdir(binDir, { recursive: true });
      await fs.writeFile(path.join(binDir, BIN), "");
      const nested = path.join(root, "packages", "core");
      await fs.mkdir(nested, { recursive: true });

      // The bin lives at the root's node_modules, but the manifest dir is
      // nested — the resolver must still find it by walking up.
      assert.equal(resolveArchLinterBin(nested), path.join(binDir, BIN));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("returns null when no installed bin is found (so callers report it distinctly)", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "arch-bin-"));
    try {
      assert.equal(resolveArchLinterBin(root), null);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // Yarn only creates a node_modules/.bin entry for a bin target that exists at
  // install time. The linter's target is a build artifact, so in a fresh
  // checkout (install runs before the first build) the shim is never created
  // and the gate resolved nothing. Reading the package's own bin field is
  // immune to that ordering.
  it("falls back to the package's bin target when no .bin shim was created", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "arch-bin-"));
    try {
      const binTarget = await installPackage(root, "@hexagen/arch-linter", {
        built: true,
      });
      const nested = path.join(root, "packages", "core");
      await fs.mkdir(nested, { recursive: true });

      assert.equal(resolveArchLinterBin(nested), binTarget);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves the published @hexagen-monaco scope too", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "arch-bin-"));
    try {
      const binTarget = await installPackage(
        root,
        "@hexagen-monaco/arch-linter",
        {
          built: true,
        },
      );
      assert.equal(resolveArchLinterBin(root), binTarget);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("returns null when the package is present but unbuilt (never a false 'found')", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "arch-bin-"));
    try {
      await installPackage(root, "@hexagen/arch-linter", { built: false });

      // An installed-but-unbuilt linter cannot verify anything, so it must read
      // as "not installed" rather than resolve to a path that fails at exec.
      assert.equal(resolveArchLinterBin(root), null);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("prefers the .bin shim over the package fallback", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "arch-bin-"));
    try {
      const binDir = path.join(root, "node_modules", ".bin");
      await fs.mkdir(binDir, { recursive: true });
      await fs.writeFile(path.join(binDir, BIN), "");
      await installPackage(root, "@hexagen/arch-linter", { built: true });

      assert.equal(resolveArchLinterBin(root), path.join(binDir, BIN));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // Guard: this repo must be able to resolve its own linter. Without it, the
  // CI architecture gate can regress to "arch-linter not installed" — which is
  // how it went unverified in the first place (AUD-010). turbo.json wires
  // `@hexagen/sync#test` to `@hexagen/arch-linter#build` so dist/ is present.
  it("resolves the arch-linter installed in this monorepo", () => {
    assert.notEqual(
      resolveArchLinterBin(process.cwd()),
      null,
      "arch-linter is unresolvable from this repo — build @hexagen/arch-linter " +
        "(the strict sync gate depends on this resolving)",
    );
  });
});

describe("archLinterExecFromBin", () => {
  it("runs a .bin shim directly with the extra arguments", () => {
    assert.deepEqual(
      archLinterExecFromBin(
        "/w/node_modules/.bin/hexagen-lint",
        ["--json"],
        "/usr/bin/node",
        "linux",
      ),
      { file: "/w/node_modules/.bin/hexagen-lint", args: ["--json"] },
    );
  });

  it("launches a raw .js bin target through the given interpreter", () => {
    assert.deepEqual(
      archLinterExecFromBin(
        "/w/node_modules/@hexagen/arch-linter/dist/index.js",
        ["--json"],
        "/usr/bin/node",
        "linux",
      ),
      {
        file: "/usr/bin/node",
        args: ["/w/node_modules/@hexagen/arch-linter/dist/index.js", "--json"],
      },
    );
  });

  it("keeps spaces, quotes, $() and backticks inside one argument", () => {
    for (const odd of [
      "/my dir/dist/index.mjs",
      '/my"dir/dist/index.js',
      "/my$(x)dir/dist/index.js",
      "/my`x`dir/dist/index.cjs",
    ]) {
      assert.deepEqual(
        archLinterExecFromBin(
          odd,
          ["--base-ref", "a b"],
          "/my node/node",
          "linux",
        ),
        { file: "/my node/node", args: [odd, "--base-ref", "a b"] },
      );
    }
  });

  it("refuses a non-.js shim on win32, where it cannot start without a shell", () => {
    assert.equal(
      archLinterExecFromBin("/w/.bin/hexagen-lint.cmd", [], "node", "win32"),
      null,
    );
  });
});

describe("resolveArchLinterExec", () => {
  it("resolves a package .js entry through the interpreter as the win32 resolver does", () => {
    // The resolver for a package entry is platform-independent: a .js file is
    // always started through the interpreter, never a shim or a shell.
    assert.deepEqual(
      archLinterExecFromBin(
        "C:\\p\\arch-linter\\bin.js",
        ["--json"],
        "C:\\node.exe",
        "win32",
      ),
      { file: "C:\\node.exe", args: ["C:\\p\\arch-linter\\bin.js", "--json"] },
    );
  });

  it("prefers the package .js entry over a .bin shim at the same level", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-exec-"));
    try {
      const binDir = path.join(root, "node_modules", ".bin");
      await fs.mkdir(binDir, { recursive: true });
      await fs.writeFile(path.join(binDir, BIN), "");
      const entry = await installPackage(root, "@hexagen/arch-linter", {
        built: true,
      });
      assert.deepEqual(resolveArchLinterExec(root, ["--json"]), {
        file: process.execPath,
        args: [entry, "--json"],
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("runs a lone posix .bin shim directly", async () => {
    if (process.platform === "win32") return;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-exec-"));
    try {
      const binDir = path.join(root, "node_modules", ".bin");
      await fs.mkdir(binDir, { recursive: true });
      await fs.writeFile(path.join(binDir, BIN), "");
      assert.deepEqual(resolveArchLinterExec(root, ["x y"]), {
        file: path.join(binDir, BIN),
        args: ["x y"],
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("returns null when nothing is installed", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-exec-"));
    try {
      assert.equal(resolveArchLinterExec(root), null);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("resolveToolLinterBin", () => {
  it("returns the package's entry found above the tool's folder, not a .bin shim", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "arch-bin-"));
    try {
      const binDir = path.join(root, "node_modules", ".bin");
      await fs.mkdir(binDir, { recursive: true });
      await fs.writeFile(path.join(binDir, BIN), "");
      const entry = await installPackage(root, "@hexagen-monaco/arch-linter", {
        built: true,
      });
      const toolDir = path.join(root, "node_modules", "tool", "dist");

      assert.equal(resolveToolLinterBin(toolDir), entry);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("toolLinterCommand", () => {
  it("passes a relative workspace root to the linter as an absolute path", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "arch-bin-"));
    try {
      const entry = await installPackage(root, "@hexagen/arch-linter", {
        built: true,
      });
      const workspace = path.join(root, "project");

      assert.deepEqual(
        toolLinterCommand(path.relative(process.cwd(), workspace), [], root),
        { file: process.execPath, args: [entry, "--root", workspace] },
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("starting a real child process without a shell", () => {
  it("delivers every argument byte-for-byte, including a stub path with spaces, quotes, $() and backticks", async () => {
    // Works on every platform: the stub is a .js file started through the
    // current Node, so no shell or shim is involved.
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "arch-bin-"));
    try {
      const odd =
        process.platform === "win32"
          ? "a b $(x) `y` #"
          : 'a b "q" $(touch pwned) `touch pwned2` ; &';
      const dir = path.join(root, odd);
      await fs.mkdir(dir, { recursive: true });
      const stub = path.join(dir, "stub.js");
      await fs.writeFile(
        stub,
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));",
      );
      const wanted = [odd, "--base-ref", 'x "y" $(z) `w`'];
      const found = archLinterExecFromBin(stub, wanted);
      assert.notEqual(found, null);
      const { stdout } = await promisify(execFile)(found!.file, found!.args, {
        cwd: root,
      });
      assert.deepEqual(JSON.parse(stdout), wanted);
      await assert.rejects(fs.access(path.join(root, "pwned")));
      await assert.rejects(fs.access(path.join(root, "pwned2")));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
