import { describe, it, expect } from "vitest";
import { globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The production build resolves `lucide-react` from the monorepo root
 * (`resolve.modules` in next.config.mjs puts the root `node_modules` first),
 * while Vitest and `tsc` resolve apps/web's own, older copy. An icon that only
 * the older copy exports passes both and is `undefined` in the shipped bundle,
 * so every imported name is checked against the copy that ships.
 */
const webRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const shipped = createRequire(path.resolve(webRoot, "../../package.json"))(
  "lucide-react",
) as Record<string, unknown>;

const LUCIDE_IMPORT = /import\s*\{([^}]*)\}\s*from\s*["']lucide-react["']/g;

function importedIcons(): { file: string; name: string }[] {
  return globSync("{app,components,features,lib}/**/*.{ts,tsx}", {
    cwd: webRoot,
  }).flatMap((file) =>
    [
      ...readFileSync(path.join(webRoot, file), "utf8").matchAll(LUCIDE_IMPORT),
    ].flatMap((match) =>
      match[1]
        .split(",")
        .map((specifier) => specifier.trim())
        .filter((specifier) => specifier && !specifier.startsWith("type "))
        .map((specifier) => ({ file, name: specifier.split(/\s+as\s+/)[0] })),
    ),
  );
}

describe("lucide-react icons", () => {
  it("imports only icons that the bundled lucide-react exports", () => {
    const icons = importedIcons();
    expect(icons.length).toBeGreaterThan(50);
    expect(icons.filter(({ name }) => !(name in shipped))).toEqual([]);
  });
});
