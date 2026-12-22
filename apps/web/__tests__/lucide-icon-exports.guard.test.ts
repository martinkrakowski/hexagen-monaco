import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The production build resolves `lucide-react` from the monorepo root
 * (`resolve.modules` in next.config.mjs puts the root `node_modules` first),
 * while Vitest and `tsc` resolve apps/web's own, older copy. An icon that only
 * the older copy exports passes both and is `undefined` in the shipped bundle,
 * so every imported name is checked against the copy that ships. The workspace
 * packages are scanned too, because the web bundle includes them.
 */
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const shipped = createRequire(path.join(repoRoot, "package.json"))(
  "lucide-react",
) as Record<string, unknown>;

const LUCIDE_IMPORT = /import\s*\{([^}]*)\}\s*from\s*["']lucide-react["']/g;

const SOURCE_DIRS = [
  ...["app", "components", "features", "lib"].map((dir) => `apps/web/${dir}`),
  ...readdirSync(path.join(repoRoot, "packages")).map(
    (name) => `packages/${name}/src`,
  ),
].filter((dir) => existsSync(path.join(repoRoot, dir)));

function sourceFiles(dir: string): string[] {
  return readdirSync(path.join(repoRoot, dir), {
    recursive: true,
    encoding: "utf8",
  })
    .filter((file) => /\.tsx?$/.test(file))
    .map((file) => path.join(dir, file));
}

function importedIcons(): { file: string; name: string }[] {
  return SOURCE_DIRS.flatMap(sourceFiles).flatMap((file) =>
    [
      ...readFileSync(path.join(repoRoot, file), "utf8").matchAll(
        LUCIDE_IMPORT,
      ),
    ].flatMap((match) =>
      (match[1] ?? "")
        .split(",")
        .map((specifier) => specifier.trim())
        .filter((specifier) => specifier && !specifier.startsWith("type "))
        .map((specifier) => ({
          file,
          name: specifier.split(/\s+as\s+/)[0] ?? specifier,
        })),
    ),
  );
}

describe("lucide-react icons", () => {
  it("imports only icons that the bundled lucide-react exports", () => {
    const icons = importedIcons();
    const files = new Set(icons.map(({ file }) => file));
    expect(files).toContain(
      path.normalize("packages/ui/src/elements/CopyButton.tsx"),
    );
    expect(files).toContain(
      path.normalize("apps/web/features/brownfield/views/TierPickerView.tsx"),
    );
    // population-guard: the two files above prove that icons were found
    expect(icons.filter(({ name }) => !(name in shipped))).toEqual([]);
  });
});
