/**
 * `monorepo.license` — the optional manifest key that puts a `license` field in
 * every generated package.json (root, packages/*, apps/*). Absent, the output
 * must stay byte-identical to what it was before the key existed.
 */
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, it } from "vitest";
import { generateApps } from "../../src/generators/apps.js";
import { BUILTIN_FRAMEWORK_TEMPLATES } from "../../src/generators/apps-framework-templates.js";
import {
  insertLicense,
  MAX_LICENSE_LENGTH,
} from "../../src/generators/license.js";
import { generatePackageJson } from "../../src/generators/package-json.js";
import { generateRootFiles } from "../../src/generators/root-files.js";
import type {
  App,
  AppFramework,
  Manifest,
  MonorepoConfig,
} from "../../src/types/manifest.js";
import {
  readJson,
  readText,
  withTempWorkspace,
} from "../helpers/fs-helpers.js";
import { createSpyLogger, messagesAt } from "../helpers/spy-logger.js";
import { makeConfig } from "../helpers/test-config.js";

const ROOT = "package.json";
const PKG = "packages/billing/package.json";
const APP = "apps/web/package.json";

async function generateAll(
  workspaceRoot: string,
  monorepo: MonorepoConfig | undefined,
  logger = createSpyLogger(),
): Promise<void> {
  const manifest: Manifest = {
    system: "acme",
    scope: "acme",
    ...(monorepo ? { monorepo } : {}),
    bounded_contexts: [{ name: "billing" }],
    apps: [{ name: "web", framework: "next.js" }],
  };
  const config = makeConfig(workspaceRoot, manifest, {
    logger,
    enableApps: true,
  });
  await generateRootFiles({ ...config, forceRoot: true });
  await generatePackageJson(
    path.join(workspaceRoot, "packages", "billing"),
    "billing",
    config,
  );
  await generateApps(config);
}

describe("monorepo.license", () => {
  it("reaches the root, package and app package.json, next to private: true", async () => {
    await withTempWorkspace(async ({ workspaceRoot }) => {
      await generateAll(workspaceRoot, { license: "Apache-2.0" });
      for (const rel of [ROOT, PKG, APP]) {
        const text = await readText(path.join(workspaceRoot, rel));
        assert.ok(
          text.includes('  "private": true,\n  "license": "Apache-2.0",\n'),
          `${rel}:\n${text}`,
        );
        JSON.parse(text);
      }
    });
  });

  it("only adds that one line: without the key no file has a license field", async () => {
    await withTempWorkspace(async ({ workspaceRoot: withKey }) => {
      await withTempWorkspace(async ({ workspaceRoot: without }) => {
        await generateAll(withKey, { license: "MIT" });
        await generateAll(without, undefined);
        for (const rel of [ROOT, PKG, APP]) {
          const licensed = await readText(path.join(withKey, rel));
          const plain = await readText(path.join(without, rel));
          assert.ok(!plain.includes('"license"'), rel);
          assert.equal(licensed.replace('  "license": "MIT",\n', ""), plain);
        }
      });
    });
  });

  it("escapes the value and keeps braces as written", async () => {
    await withTempWorkspace(async ({ workspaceRoot }) => {
      const license = 'SEE LICENSE IN "{system}}$&.md"';
      await generateAll(workspaceRoot, { license });
      for (const rel of [ROOT, PKG, APP]) {
        const pkg = await readJson(path.join(workspaceRoot, rel));
        assert.equal(pkg.license, license, rel);
      }
    });
  });

  it.each([
    ["blank", "  "],
    ["not a string", 42],
    ["too long", "x".repeat(MAX_LICENSE_LENGTH + 1)],
  ])(
    "a value that is %s is ignored with one warning",
    async (_label, value) => {
      await withTempWorkspace(async ({ workspaceRoot }) => {
        const logger = createSpyLogger();
        await generateAll(
          workspaceRoot,
          { license: value } as unknown as MonorepoConfig,
          logger,
        );
        for (const rel of [ROOT, PKG, APP]) {
          const pkg = await readJson(path.join(workspaceRoot, rel));
          assert.ok(!("license" in pkg), rel);
        }
        const warnings = messagesAt(logger, "warn").filter((m) =>
          m.includes("monorepo.license"),
        );
        assert.equal(warnings.length, 1);
      });
    },
  );

  it("accepts a value of exactly the maximum length", async () => {
    await withTempWorkspace(async ({ workspaceRoot }) => {
      const license = "x".repeat(MAX_LICENSE_LENGTH);
      await generateAll(workspaceRoot, { license });
      for (const rel of [ROOT, PKG, APP]) {
        const pkg = await readJson(path.join(workspaceRoot, rel));
        assert.equal(pkg.license, license, rel);
      }
    });
  });

  it("fills a package that has none and keeps one that was set by hand", async () => {
    await withTempWorkspace(async ({ workspaceRoot }) => {
      const pkgPath = path.join(workspaceRoot, PKG);
      await generateAll(workspaceRoot, undefined);
      await generateAll(workspaceRoot, { license: "MIT" });
      assert.equal((await readJson(pkgPath)).license, "MIT");

      const edited = { ...(await readJson(pkgPath)), license: "ISC" };
      await fs.writeFile(pkgPath, JSON.stringify(edited, null, 2) + "\n");
      await generateAll(workspaceRoot, { license: "MIT" });
      assert.equal((await readJson(pkgPath)).license, "ISC");
    });
  });

  it("leaves author-supplied templates verbatim", async () => {
    await withTempWorkspace(async ({ workspaceRoot }) => {
      const template = '{\n  "name": "own",\n  "private": true,\n  "x": 1\n}\n';
      const app: App = { name: "web", framework: "next.js" };
      const manifest: Manifest = {
        system: "acme",
        monorepo: {
          license: "MIT",
          rootFiles: { packageJson: { template } },
        },
        apps: [app],
        generator: {
          sync: {
            apps: {
              enabled: true,
              frameworks: { "next.js": { packageJson: { template } } },
            },
          },
        },
      };
      const config = makeConfig(workspaceRoot, manifest);
      await generateRootFiles({ ...config, forceRoot: true });
      await generateApps(config);
      assert.equal(await readText(path.join(workspaceRoot, ROOT)), template);
      assert.equal(await readText(path.join(workspaceRoot, APP)), template);
    });
  });

  it("every built-in app template has the line the field is placed after", () => {
    const frameworks = Object.keys(
      BUILTIN_FRAMEWORK_TEMPLATES,
    ) as AppFramework[];
    assert.ok(frameworks.length > 0);
    for (const framework of frameworks) {
      const template =
        BUILTIN_FRAMEWORK_TEMPLATES[framework]?.packageJson?.template;
      if (!template) continue;
      const pkg = insertLicense(template, "MIT");
      assert.ok(pkg.includes('"license": "MIT"'), framework);
    }
  });
});
