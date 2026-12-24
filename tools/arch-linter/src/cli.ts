#!/usr/bin/env node
/// <reference types='node' />
import * as fs from "fs";
import { Project } from "ts-morph";
import path from "node:path";
import { createConsoleLogger } from "./logger.js";
import {
  collectOtherReferences,
  type ModuleReference,
  type ReferenceForm,
} from "./module-references.js";
import { loadLinterConfig } from "./linter-config.js";
import {
  createCompilerFileSystem,
  createProjectFiles,
} from "./project-files.js";
import {
  isFileUnderModule,
  isInside,
  isProjectSource,
  moduleRootsOutside,
} from "./module-file-scope.js";
// Manifest validation uses the schema from @hexagen/project-configuration
// (packages/project-configuration/src/domain/model/manifest-schema/manifest-schema.ts)
// via mergeSplitManifest(). Do not add a local schema to this package —
// the authoritative schema lives with the domain that owns the manifest.
import { mergeSplitManifest } from "@hexagen/project-configuration/server";
import type { Manifest } from "@hexagen/sync";
import {
  describeSubpathViolation,
  isSubpathViolation,
} from "./subpath-violation.js";
import {
  buildManifestImportGrants,
  describeCrossPackageViolation,
  isCrossPackageViolation,
  resolveImportedWorkspace,
} from "./cross-package-violation.js";
import {
  matchingImportScope,
  resolveLintScope,
  resolvedPathIsWorkspaceImport,
  scopesToTry,
  unscopedContextImport,
} from "./resolve-scope.js";
import {
  isEmptyLayout,
  loadLayoutConfig,
  matchesIgnorePattern,
  type LayoutConfig,
} from "./layout-config.js";
import {
  checkUnexpectedMarker,
  checkMissingMarker,
} from "./server-marker-violation.js";
import {
  checkRequiredCommunication,
  type CrossContextEdgeInput,
} from "./required-communication-violation.js";
import {
  checkContextDeclarations,
  collectDeclaredElements,
  collectExportedNames,
  contextDeclarationsEnforced,
} from "./context-declaration-violation.js";
import type { LayerRules } from "./layer-import-violation.js";
import {
  describeLayerImportViolation,
  getLayerAllowedImports,
  importPathSatisfiesLayers,
  isSharedKernelAllowed,
} from "./layer-import-violation.js";
import type { OptionalYamlConfig } from "./optional-yaml-config.js";
import { loadOptionalYamlConfig } from "./optional-yaml-config.js";
import {
  checkCrossLayerRelativeImport,
  checkNodeBuiltinInLayer,
  checkNpmPackageInApplication,
  checkNpmPackageInDomain,
  DEFAULT_LAYER_NAMES,
  resolveFileHexagonalLayer,
} from "./layer-purity-violation.js";
import type { BaselineEntry, ViolationRecord } from "./ratchet-baseline.js";
import { checkDomGlobals } from "./dom-global-violation.js";
import { checkInPortUnknown } from "./in-port-unknown-violation.js";
import { checkSourceOutsideLayers } from "./source-outside-layers-violation.js";
import {
  DEFAULT_BASELINE_RELATIVE_PATH,
  mergeSuppressionMetadata,
  parseBaseline,
  partitionAgainstBaseline,
  serializeBaseline,
  violationKey,
} from "./ratchet-baseline.js";
import {
  computePrDiff,
  formatPrComment,
  parseBaseBaselineText,
  parseRenameNameStatus,
} from "./pr-diff.js";
import {
  renameNameStatus,
  resolveBaseRef,
  showFileAtRef,
  stagedFiles,
} from "./git-ops.js";
import { readBaseRules } from "./base-rules.js";
import {
  classifyBaselineLoosened,
  classifyRulesLoosened,
  resolveWorkspacesDir,
  type RuleLoosening,
} from "./rules-loosened.js";
import {
  LINTER_CONFIG_FILE,
  buildVerdictAssumptions,
  formatAssumptionDetails,
  formatStrictFailures,
  type ModuleRootMissing,
  type ModuleSkip,
  type RuleFileMissing,
} from "./verdict-assumptions.js";

const logger = createConsoleLogger(process.argv.includes("--json"));

// ─── Exit-code vocabulary ───────────────────────────────────────────────────
//
//   0  ran to completion, tree is compliant
//   1  ran to completion, found violations NOT in the baseline
//   2  COULD NOT RUN — nothing was checked, so trust nothing
//
// 2 exists because 1 used to mean both "found violations" and every fail-closed
// abort in this file (no project root, missing/unloadable manifest, a config or
// baseline that exists but will not parse). A caller that cannot tell those
// apart cannot tell "the gate found problems" from "the gate never ran", which
// is the same class of defect as reporting a pass you never verified. The
// launcher at `bin/lint-arch.mjs` uses 2 for the same meaning when this file's
// build output is missing entirely.
//
// The aborts themselves are unchanged and still non-zero, so anything that only
// asks "did this succeed?" behaves exactly as before.
const EXIT_COULD_NOT_RUN = 2;

// `--json` line format version. Additive keys keep it; a removed or
// re-typed key bumps it (docs/planning/consumer-contract-and-fleet-integration.md, H2/H3).
const LINT_JSON_SCHEMA_VERSION = 1;

// ─── Dynamic Project Root Discovery ─────────────────────────────────────────

function findProjectRoot(): string {
  // A. CLI argument override (--root <path>)
  const rootArgIndex = process.argv.indexOf("--root");
  if (rootArgIndex !== -1 && process.argv[rootArgIndex + 1]) {
    return path.resolve(process.argv[rootArgIndex + 1]);
  }

  // B. Environment variable override
  if (process.env.HEXAGEN_ROOT) {
    return path.resolve(process.env.HEXAGEN_ROOT);
  }

  // C. Walk up from cwd() to find .architecture/manifest.yaml or layout.yaml
  let dir = process.cwd();
  while (dir !== path.dirname(dir)) {
    const archDir = path.join(dir, ".architecture");
    if (
      fs.existsSync(path.join(archDir, "manifest.yaml")) ||
      fs.existsSync(path.join(archDir, "layout.yaml"))
    ) {
      return dir;
    }
    dir = path.dirname(dir);
  }

  // D. Walk up to find monorepo root (package.json with workspaces)
  dir = process.cwd();
  while (dir !== path.dirname(dir)) {
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        if (pkg.workspaces) return dir;
      } catch {
        // Ignore parse errors and continue upward
      }
    }
    dir = path.dirname(dir);
  }

  // E. Fatal Error (Strict Mode)
  logger.error(
    "FATAL ERROR: Could not find project root. No .architecture/manifest.yaml found.",
  );
  logger.error(
    "Please run this command from within a HexaGen project, or specify the root using --root <path> or the HEXAGEN_ROOT environment variable.",
  );
  process.exit(EXIT_COULD_NOT_RUN);
}

const ROOT_DIR = findProjectRoot();

// `--contained` reads nothing outside the project root, with links resolved.
// `hexagen scan` sets it: a tree to import is judged by its own files. Without
// it a tsconfig may still extend one above the root, as in a monorepo.
const CONTAINED = process.argv.includes("--contained");
const projectFiles = createProjectFiles(ROOT_DIR, CONTAINED);

// ─── Configuration Paths ────────────────────────────────────────────────────

// --manifest <path> overrides the default manifest location.
// When provided, the linter reads this file instead of .architecture/manifest.yaml.
// All other config paths (layer-rules, linter-config, tsconfig) still resolve
// from ROOT_DIR so that the linter can still find the project's invariants.
const manifestArgIndex = process.argv.indexOf("--manifest");
const MANIFEST_PATH =
  manifestArgIndex !== -1 && process.argv[manifestArgIndex + 1]
    ? path.resolve(process.argv[manifestArgIndex + 1])
    : path.join(ROOT_DIR, ".architecture", "manifest.yaml");
const LAYER_RULES_PATH = path.join(
  ROOT_DIR,
  ".architecture",
  "invariants",
  "layer-rules.yaml",
);
const LINTER_CONFIG_PATH = path.join(
  ROOT_DIR,
  ".architecture",
  "invariants",
  "linter-config.yaml",
);
const LAYOUT_PATH = path.join(ROOT_DIR, ".architecture", "layout.yaml");
const tsconfigArgIndex = process.argv.indexOf("--tsconfig");
const tsconfigArg =
  tsconfigArgIndex !== -1 ? process.argv[tsconfigArgIndex + 1] : undefined;
if (tsconfigArgIndex !== -1 && (!tsconfigArg || tsconfigArg.startsWith("-"))) {
  logger.error("FATAL ERROR: --tsconfig requires a path argument.");
  process.exit(EXIT_COULD_NOT_RUN);
}

// ─── Ratchet baseline (ADR-0054 §1) ─────────────────────────────────────────
//
// `--baseline <path>` overrides the location; `--update-baseline` rewrites the
// file from the current run instead of enforcing against it (seeding, and
// deliberate regeneration). The baseline is resolved from ROOT_DIR so a
// generated project inherits the same convention with zero configuration, and
// so `--root <elsewhere> --baseline ci/base.json` names a file inside the
// project being linted rather than one beside whatever cwd the run started in.
// An absolute `--baseline` is honoured as given (path.resolve keeps it).
//
// A `--baseline` with no value is FATAL rather than a silent fall back to the
// default path: enforcing against a different file than the one the caller
// named is exactly the "reported a pass it never verified" failure the
// fail-closed contract below exists to prevent.
const baselineArgIndex = process.argv.indexOf("--baseline");
const baselineArg =
  baselineArgIndex !== -1 ? process.argv[baselineArgIndex + 1] : undefined;
if (baselineArgIndex !== -1 && (!baselineArg || baselineArg.startsWith("-"))) {
  logger.error("FATAL ERROR: --baseline requires a path argument.");
  logger.error(
    "  Refusing to fall back to the default baseline: that would enforce against a different file than the one requested.",
  );
  process.exit(EXIT_COULD_NOT_RUN);
}
const BASELINE_PATH = baselineArg
  ? path.resolve(ROOT_DIR, baselineArg)
  : path.join(ROOT_DIR, ...DEFAULT_BASELINE_RELATIVE_PATH.split("/"));
const UPDATE_BASELINE = process.argv.includes("--update-baseline");
// `--ratchet` is the documented public name for the default baseline mode.
// It is accepted so CI / the composite action can name the contract; the
// linter already ratchets whenever a baseline file is present.
const RATCHET = process.argv.includes("--ratchet");
void RATCHET;
const STAGED = process.argv.includes("--staged");
const PR_DIFF = process.argv.includes("--pr-diff");
const JSON_MODE = process.argv.includes("--json");
// `--assumptions` prints every entry behind the one-line summary.
// `--strict-assumptions` fails (exit 1) on the ones a project can fix.
const SHOW_ASSUMPTIONS = process.argv.includes("--assumptions");
const STRICT_ASSUMPTIONS = process.argv.includes("--strict-assumptions");
// Rules this change loosens are reported under `--pr-diff`; failing on them is
// opt-in. A flag, not a config key: a key would be one more rule the change
// itself could edit, and a project could never loosen anything on purpose.
const FAIL_ON_LOOSENED = process.argv.includes("--fail-on-loosened");
if (FAIL_ON_LOOSENED && !PR_DIFF) {
  logger.error(
    "FATAL ERROR: --fail-on-loosened requires --pr-diff. Refusing to pass a comparison that never ran.",
  );
  process.exit(EXIT_COULD_NOT_RUN);
}
const baseRefArgIndex = process.argv.indexOf("--base-ref");
const baseRefArg =
  baseRefArgIndex !== -1 ? process.argv[baseRefArgIndex + 1] : undefined;
if (baseRefArgIndex !== -1 && (!baseRefArg || baseRefArg.startsWith("-"))) {
  logger.error("FATAL ERROR: --base-ref requires a git ref argument.");
  process.exit(EXIT_COULD_NOT_RUN);
}
const commentFileArgIndex = process.argv.indexOf("--comment-file");
const commentFileArg =
  commentFileArgIndex !== -1
    ? process.argv[commentFileArgIndex + 1]
    : undefined;
if (
  commentFileArgIndex !== -1 &&
  (!commentFileArg || commentFileArg.startsWith("-"))
) {
  logger.error("FATAL ERROR: --comment-file requires a path argument.");
  process.exit(EXIT_COULD_NOT_RUN);
}

// ─── Load Manifest (Strict Mode) ────────────────────────────────────────────

if (!fs.existsSync(MANIFEST_PATH)) {
  logger.error(
    `FATAL ERROR: Architecture manifest not found at ${MANIFEST_PATH}`,
  );
  logger.error("The linter requires a manifest to validate against. Aborting.");
  process.exit(EXIT_COULD_NOT_RUN);
}

let manifest: Manifest;
try {
  manifest = (await mergeSplitManifest(ROOT_DIR, MANIFEST_PATH)) as Manifest;
} catch (e) {
  const error = e as Error;
  logger.error(
    `FATAL ERROR: Could not load architecture manifest from ${MANIFEST_PATH}`,
  );
  if (error.message) {
    logger.error(`  ${error.message}`);
  }
  process.exit(EXIT_COULD_NOT_RUN);
}

// ─── Dynamic Scope and Workspace Path ───────────────────────────────────────

// SCOPE must match what the generator emits — see resolveLintScope (a
// dependency-free mirror of @hexagen/sync's resolveScope).
const SCOPE = `@${resolveLintScope(manifest)}`;

const workspacesDir = resolveWorkspacesDir(manifest);
const PKG_ROOT_PATH = path.join(ROOT_DIR, workspacesDir);

// ─── Load Optional Configs ──────────────────────────────────────────────────

/** Invariants files that are absent; what runs instead goes into the verdict. */
const ruleFilesMissing: RuleFileMissing[] = [];

const readUtf8 = async (p: string) => projectFiles.readText(p);

/**
 * Apply an optional-config load, holding the linter's fail-closed contract.
 *
 * A MISSING file legitimately falls back to defaults — that is the documented
 * behavior for a project that declares no invariants. A file that EXISTS and
 * cannot be read or parsed is fatal instead: defaulting there would disable
 * every rule the file declares and the run would still print "Architecture is
 * compliant", reporting a pass it never verified.
 */
function useOptionalConfig<T>(
  load: OptionalYamlConfig<T>,
  filePath: string,
  fileName: string,
): T {
  switch (load.kind) {
    case "loaded":
      return load.value;
    case "missing":
      logger.warn(
        `Could not load ${fileName} from ${filePath}, using defaults`,
      );
      return {} as T;
    case "invalid":
      logger.error(
        `FATAL ERROR: ${fileName} exists but could not be loaded from ${filePath}`,
      );
      logger.error(`  ${load.reason}`);
      logger.error(
        "  Refusing to fall back to defaults: that would silently disable the rules this file declares and still report compliance.",
      );
      process.exit(EXIT_COULD_NOT_RUN);
  }
}

const layerRulesLoad = await loadOptionalYamlConfig<LayerRules>(
  LAYER_RULES_PATH,
  readUtf8,
);
if (layerRulesLoad.kind === "missing") {
  ruleFilesMissing.push({
    file: ".architecture/invariants/layer-rules.yaml",
    effect: "layer imports are checked against the built-in defaults",
  });
}
const layerRules = useOptionalConfig(
  layerRulesLoad,
  LAYER_RULES_PATH,
  "layer-rules.yaml",
);

const LAYOUT_CONFIG_PATH = path.join(ROOT_DIR, ".architecture", "layout.yaml");
const layoutConfig = (useOptionalConfig(
  await loadOptionalYamlConfig<{ layers?: unknown }>(
    LAYOUT_CONFIG_PATH,
    readUtf8,
  ),
  LAYOUT_CONFIG_PATH,
  "layout.yaml",
) || {}) as { layers?: unknown };

/**
 * `layers` absent → hexagonal defaults. `layers` present but not an array of
 * nonempty strings (e.g. `layers: domain`) is FATAL: `layers?.[0]` on a string
 * is the first character and would silently skip every purity check.
 */
function resolveLayoutLayers(raw: { layers?: unknown }): {
  domain: string;
  application: string;
  all: readonly string[];
} {
  if (raw.layers === undefined) {
    return {
      domain: "domain",
      application: "application",
      all: [],
    };
  }
  const layers = raw.layers;
  if (
    !Array.isArray(layers) ||
    layers.length === 0 ||
    layers.some((layer) => typeof layer !== "string" || layer.trim() === "")
  ) {
    logger.error(
      "FATAL ERROR: layout.yaml 'layers' must be a non-empty array of nonempty strings.",
    );
    logger.error(
      "  Refusing to default: a scalar such as `layers: domain` would be read as the character 'd' and skip every layer check.",
    );
    process.exit(EXIT_COULD_NOT_RUN);
  }
  const namedDomain = layers.find((layer) => layer === "domain");
  const namedApplication = layers.find((layer) => layer === "application");
  return {
    domain: namedDomain ?? layers[0],
    application: namedApplication ?? layers[1] ?? "application",
    all: layers,
  };
}

const layoutLayers = resolveLayoutLayers(layoutConfig);
const DOMAIN_LAYER = layoutLayers.domain;
const APPLICATION_LAYER = layoutLayers.application;

const linterConfigLoad = await loadLinterConfig(LINTER_CONFIG_PATH);
if (linterConfigLoad.kind === "missing") {
  ruleFilesMissing.push({
    file: LINTER_CONFIG_FILE,
    effect: "imports are checked against the manifest and built-in defaults",
  });
}
const linterConfig = useOptionalConfig(
  linterConfigLoad,
  LINTER_CONFIG_PATH,
  "linter-config.yaml",
);

/**
 * `context-declaration-drift` is OPT-IN (see LinterConfig.context_declarations).
 *
 * Absent config means OFF. A generated project's manifest declares elements by
 * FILE NAME and, with stubs disabled, deliberately does not materialise them —
 * so enforcing there fails a scaffold for being a scaffold. Only a repo that
 * declares its manifest to be a curated registry gets the rule.
 */
const ENFORCE_CONTEXT_DECLARATIONS = contextDeclarationsEnforced(linterConfig);

/** Opt-in, same shape: see `import_forms` in LinterConfig. */
const ENFORCE_IMPORT_FORMS = linterConfig.import_forms?.enforce === true;

/** Opt-in, same shape: see `application_packages` in LinterConfig. */
const ENFORCE_APPLICATION_PACKAGES =
  linterConfig.application_packages?.enforce === true;

/** Opt-in, same shape: see `domain_globals` in LinterConfig. */
const ENFORCE_DOMAIN_GLOBALS = linterConfig.domain_globals?.enforce === true;

/** Opt-in, same shape: see `source_outside_layers` in LinterConfig. */
const ENFORCE_SOURCE_LAYERS =
  linterConfig.source_outside_layers?.enforce === true;

const layoutLoad = await loadLayoutConfig(LAYOUT_PATH, readUtf8);
let layout: LayoutConfig | undefined;
switch (layoutLoad.kind) {
  case "missing":
    layout = undefined;
    break;
  case "invalid":
    logger.error(
      `FATAL ERROR: layout.yaml exists but could not be loaded from ${LAYOUT_PATH}`,
    );
    logger.error(`  ${layoutLoad.reason}`);
    logger.error(
      "  Refusing to continue: a misspelled mapping would silently produce a partial report.",
    );
    process.exit(EXIT_COULD_NOT_RUN);
    break;
  case "loaded":
    layout = isEmptyLayout(layoutLoad.value) ? undefined : layoutLoad.value;
    break;
}

/**
 * Load the committed baseline.
 *
 * MISSING is legitimate — a project with no accepted debt (or one that has burnt
 * its baseline to zero and deleted the file) simply enforces everything. A file
 * that EXISTS but cannot be parsed is fatal, for the same reason a malformed
 * config is: silently treating it as empty would turn every baselined violation
 * into a failure, and silently treating it as absent would do the same — either
 * way the run would be reporting something it never verified.
 */
function loadBaseline(filePath: string): BaselineEntry[] {
  if (!fs.existsSync(filePath)) {
    logger.info(
      `No arch-lint baseline at ${path.relative(ROOT_DIR, filePath)} — every violation is enforced.`,
    );
    return [];
  }
  try {
    return parseBaseline(projectFiles.readText(filePath)).entries;
  } catch (e) {
    logger.error(
      `FATAL ERROR: arch-lint baseline exists but could not be loaded from ${filePath}`,
    );
    logger.error(`  ${(e as Error).message}`);
    logger.error(
      "  Refusing to fall back: an unreadable baseline would silently change what the ratchet enforces.",
    );
    process.exit(EXIT_COULD_NOT_RUN);
  }
}

const baselineEntries = UPDATE_BASELINE ? [] : loadBaseline(BASELINE_PATH);

// ─── Context-file attribution (context-declaration-drift) ───────────────────
//
// `mergeSplitManifest` merges each `contexts/**/context.yaml` into the manifest
// but does NOT carry the index entry's `file:` pointer onto the merged record,
// so the merged object cannot say which file a declaration came from. The
// registry-accuracy rule needs that: its finding is about a line in a YAML file,
// and both the human message and the ratchet-baseline key must name it.
//
// Rather than change a published cross-package contract to thread one field
// through, the index manifest is re-read here — one small YAML parse, no
// TypeScript work — purely to rebuild `name -> .architecture/<file>`.
//
// A monolithic manifest has no pointers, so the map is empty and every finding
// is attributed to the manifest itself. Same for a manifest this loader cannot
// re-read: attribution degrades, the check still runs. It is deliberately NOT
// fatal — unlike the config loaders above, nothing here can silently disable a
// rule, it can only make a reported finding point at a coarser file.
async function loadContextFileMap(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const load = await loadOptionalYamlConfig<{ bounded_contexts?: unknown }>(
    MANIFEST_PATH,
    readUtf8,
  );
  if (load.kind !== "loaded") return map;
  const contexts: unknown = load.value?.bounded_contexts;
  if (!Array.isArray(contexts)) return map;
  const entries: unknown[] = contexts;
  for (const entry of entries) {
    const record = entry as { name?: unknown; file?: unknown };
    if (typeof record.name !== "string" || typeof record.file !== "string") {
      continue;
    }
    map.set(
      record.name,
      `.architecture/${record.file.split("\\").join("/").replace(/^\/+/, "")}`,
    );
  }
  return map;
}

const CONTEXT_FILE_BY_NAME = await loadContextFileMap();

// ─── TypeScript Project ─────────────────────────────────────────────────────

function resolveTsconfigPath(): string {
  if (tsconfigArg) return path.resolve(ROOT_DIR, tsconfigArg);
  if (layout?.tsconfig) {
    const mapped = path.resolve(ROOT_DIR, layout.tsconfig);
    if (isInside(ROOT_DIR, mapped)) return mapped;
    logger.error(
      "FATAL ERROR: `tsconfig` in layout.yaml is outside the project root.",
    );
    logger.error(
      "  Set it to a file inside the project, or pass the file with --tsconfig <path>.",
    );
    process.exit(EXIT_COULD_NOT_RUN);
  }
  const base = path.join(ROOT_DIR, "tsconfig.base.json");
  if (fs.existsSync(base)) return base;
  return path.join(ROOT_DIR, "tsconfig.json");
}

const TSCONFIG_PATH = resolveTsconfigPath();

let project: Project;
try {
  if (!projectFiles.isFile(TSCONFIG_PATH)) {
    throw new Error(`tsconfig not found at ${TSCONFIG_PATH}`);
  }
  project = new Project({
    tsConfigFilePath: TSCONFIG_PATH,
    fileSystem: createCompilerFileSystem(ROOT_DIR, CONTAINED),
  });
} catch (e) {
  const message = e instanceof Error ? e.message : String(e);
  logger.error(
    `FATAL ERROR: Could not load TypeScript project from ${TSCONFIG_PATH}`,
  );
  logger.error(`  ${message}`);
  logger.error(
    "  Pass --tsconfig <path>, set layout.yaml `tsconfig:`, or add a tsconfig.json at the project root.",
  );
  process.exit(EXIT_COULD_NOT_RUN);
}

// ─── Helper Functions ───────────────────────────────────────────────────────

/**
 * Does this file's export surface count as the context's own?
 *
 * `__tests__/`, `*.test.ts` and `*.spec.ts` are excluded so a test fake named
 * after a port cannot make a stale registry entry look accurate; `templates/`
 * is excluded because template files are payload emitted into customer projects
 * (the same exclusion ADR-0057's own measurements used), not surface this
 * context owns.
 *
 * `.spec.` matters as much as `.test.`: both are conventional vitest filenames,
 * and a `Foo.spec.ts` sitting OUTSIDE `__tests__/` would otherwise have its
 * fakes counted as the context's production surface. A discovery pattern that
 * misses a legal test-file form is a check that passes because it looked in the
 * wrong place. Raised by CodeRabbit on #621.
 */
function countsAsContextExportSource(filePath: string): boolean {
  const posix = filePath.split(path.sep).join("/");
  if (posix.includes("/__tests__/")) return false;
  if (posix.includes("/templates/")) return false;
  return !/\.(test|spec)\.tsx?$/.test(posix);
}

/**
 * A co-located test file — `thing.test.ts` / `thing.spec.ts` (or `.tsx`) —
 * sitting NEXT TO the code it tests, rather than under `__tests__/`.
 *
 * `node-builtin-in-layer` and the two npm-package rules do not apply to such a
 * file: a unit test's `import { it } from "vitest"` and `import assert from
 * "node:assert/strict"` are the harness, not a domain dependency on I/O or a
 * third-party package. Since 0.11.0 the first two rules flagged every one of them,
 * so a project that keeps tests beside the code collected a finding per test
 * file — a verdict no changelog line, ADR or test ever asked for.
 *
 * The exemption is deliberately EXACTLY those rules, and it is NOT the
 * `isTestDoubleOrTest` skip: that one silences every import check in the
 * file, which would also drop cross-package, layer-import and subpath
 * findings from co-located tests. A test file is still held to those.
 */
function isColocatedTestFile(filePath: string): boolean {
  const posix = filePath.split(path.sep).join("/");
  return /\.(test|spec)\.tsx?$/.test(posix);
}

function isTestDoubleOrTest(filePath: string): boolean {
  const testDoubleRules = linterConfig.test_double_rules;
  if (!testDoubleRules?.allowed_cross_package_imports) return false;
  return filePath.includes("__tests__/") || filePath.includes("__tests__\\");
}

// ─── Main Lint Check ────────────────────────────────────────────────────────

/** Repo-relative, posix-separated — the identity half of a baseline key. */
function toRelativePosix(filePath: string): string {
  return path.relative(ROOT_DIR, filePath).split(path.sep).join("/");
}

/**
 * Every layer name the linter may see in a path: the hexagonal defaults plus any
 * bare layer declared in `layer-rules.yaml`, so a project that invents a layer
 * gets its relative imports classified too.
 */
const LAYER_NAMES: readonly string[] = [
  ...new Set([
    ...DEFAULT_LAYER_NAMES,
    ...Object.keys(layerRules.layers ?? {})
      .filter((name) => !name.includes("/"))
      .map((name) => name),
    ...layoutLayers.all,
  ]),
];

function contextRootAbs(moduleName: string): string {
  const mapped = layout?.contexts?.[moduleName]?.root;
  if (mapped) return path.resolve(ROOT_DIR, mapped);
  return path.join(PKG_ROOT_PATH, moduleName);
}

// A verdict covers this project only, so every module directory must be in it.
const outsideModules = moduleRootsOutside(
  ROOT_DIR,
  [
    ...new Set([
      ...(manifest.bounded_contexts ?? []).map((m: { name: string }) => m.name),
      ...Object.keys(layout?.contexts ?? {}),
    ]),
  ].map((name) => ({ name, root: contextRootAbs(name) })),
);
if (outsideModules.length > 0) {
  logger.error("FATAL ERROR: a module directory is outside the project root.");
  for (const { name, root } of outsideModules) {
    logger.error(`  ${name}: ${toRelativePosix(root)}`);
  }
  logger.error(
    "  Set its `root` in layout.yaml to a directory inside the project, or pass a --root that contains it.",
  );
  process.exit(EXIT_COULD_NOT_RUN);
}

function isIgnoredFile(filePath: string): boolean {
  if (!layout?.ignore || layout.ignore.length === 0) return false;
  return matchesIgnorePattern(toRelativePosix(filePath), layout.ignore);
}

function layoutTargetLayerAllowed(
  importPath: string,
  allowed: string[],
): boolean {
  if (!layout?.contexts) return false;
  for (const [name, ctx] of Object.entries(layout.contexts)) {
    const layer = resolveFileHexagonalLayer(importPath, {
      contextRootAbs: contextRootAbs(name),
      layerDirs: ctx.layers,
      layerNames: LAYER_NAMES,
    });
    if (layer && allowed.includes(layer)) return true;
  }
  return false;
}

/** A finding on a re-export, a dynamic import or another non-import form. */
interface OtherFormFinding {
  form: ReferenceForm;
  line: number;
  violation: ViolationRecord;
}

/** What the scan could not evaluate or does not enforce; reported with the verdict. */
interface ScanCoverage {
  otherForms: OtherFormFinding[];
  computedImports: { file: string; line: number }[];
  modulesSkipped: ModuleSkip[];
  moduleRootsMissing: ModuleRootMissing[];
  /** ignore pattern -> files it hides. */
  hiddenByPattern: Map<string, Set<string>>;
}

function checkArchitecturalIntegrity(): {
  errors: ViolationRecord[];
  filesScanned: number;
  coverage: ScanCoverage;
} {
  const otherForms: OtherFormFinding[] = [];
  const coverage: ScanCoverage = {
    otherForms,
    computedImports: [],
    modulesSkipped: [],
    moduleRootsMissing: [],
    hiddenByPattern: new Map(
      (layout?.ignore ?? []).map((pattern) => [pattern, new Set<string>()]),
    ),
  };
  const errors: ViolationRecord[] = [];
  const warnings: string[] = [];
  const modules: readonly {
    name: string;
    type?: string;
    depends_on?: string[];
    /** `layers.*` registry lists — see context-declaration-violation.ts. */
    layers?: unknown;
  }[] = manifest.bounded_contexts ?? [];
  const contextNames = new Set<string>(modules.map((m) => m.name));
  const extraScopes = [
    ...(layout?.scopes ?? []),
    ...Object.values(layout?.contexts ?? {}).flatMap((ctx) => {
      const pkgJson = path.join(
        path.resolve(ROOT_DIR, ctx.root),
        "package.json",
      );
      if (!projectFiles.isFile(pkgJson)) return [];
      try {
        const name = (
          JSON.parse(projectFiles.readText(pkgJson)) as { name?: string }
        ).name;
        if (typeof name === "string" && name.startsWith("@")) {
          return [name.slice(1).split("/")[0]];
        }
      } catch {
        return [];
      }
      return [];
    }),
  ];
  const importScopes = scopesToTry(resolveLintScope(manifest), extraScopes);
  const contextRoots = modules.map((m) => contextRootAbs(m.name));
  let filesScanned = 0;

  /** Record a violation. `specifier` is "" for findings with no import. */
  const record = (
    rule: string,
    filePath: string,
    specifier: string,
    message: string,
  ): ViolationRecord => ({
    rule,
    file: toRelativePosix(filePath),
    specifier,
    message,
  });

  // Manifest-derived import grants (ADR-0043): each context's `depends_on`
  // plus every `type: shared-kernel` context. Built once per run; the
  // invariants config remains operative as additional constraints inside
  // isCrossPackageViolation.
  const manifestGrants = buildManifestImportGrants(modules);
  const workspaceNames = new Set(modules.map((moduleInfo) => moduleInfo.name));

  const allSourceFiles = project.getSourceFiles();
  if (allSourceFiles.length === 0) {
    return { errors: [], filesScanned: 0, coverage };
  }

  modules.forEach((moduleInfo) => {
    const moduleName = moduleInfo.name;
    const modulePath = contextRootAbs(moduleName);

    // Generated repos declare contexts before the directory exists.
    // Per-module absence is not fatal; abortIfVacuous catches a fully empty scan.
    // It is not silent either (finding 0002): the module and the path that was
    // looked for are named, and `--strict-assumptions` turns them into a failure.
    if (!fs.existsSync(modulePath)) {
      const root = toRelativePosix(modulePath);
      coverage.moduleRootsMissing.push({ module: moduleName, root });
      warnings.push(
        `Module '${moduleName}' was not evaluated: its root directory was not found at ${root}.\n  Declared in: ${CONTEXT_FILE_BY_NAME.get(moduleName) ?? toRelativePosix(MANIFEST_PATH)}`,
      );
      return;
    }

    const moduleSourceFiles = project
      .getSourceFiles()
      // ts-morph paths are forward-slash on every platform; modulePath is
      // native. See module-file-scope.ts — comparing them raw scanned zero
      // files on Windows. The separator boundary still prevents 'ui' from
      // matching 'ui-projection-compiler'.
      .filter((f) => isFileUnderModule(f.getFilePath(), modulePath));

    const checkedModuleSourceFiles = moduleSourceFiles.filter((file) => {
      const filePath = file.getFilePath();
      if (filePath.includes("/dist/") || filePath.includes("\\dist\\")) {
        return false;
      }
      if (!isIgnoredFile(filePath)) return true;
      const relative = toRelativePosix(filePath);
      for (const [pattern, files] of coverage.hiddenByPattern) {
        if (matchesIgnorePattern(relative, [pattern])) files.add(relative);
      }
      return false;
    });

    if (checkedModuleSourceFiles.length === 0) {
      logger.error(
        `NOTHING WAS CHECKED for module '${moduleName}'. The module directory exists at ${path.relative(ROOT_DIR, modulePath)} but 0 source files remain after excluding dist/ and layout.yaml ignore.`,
      );
      process.exit(EXIT_COULD_NOT_RUN);
    }

    // Union of every symbol this context exports, for the registry-accuracy
    // rule below. Filled from the SAME already-parsed source files this loop
    // walks for imports: no second parse, no type resolution.
    const exportedNames = new Set<string>();

    checkedModuleSourceFiles.forEach((file) => {
      const filePath = file.getFilePath();
      filesScanned += 1;

      // A registry entry must be satisfied by the context's own production
      // surface. Tests may export a fake that happens to share a port's name,
      // and `templates/` is customer payload the host does not own — neither
      // makes a declaration true.
      if (countsAsContextExportSource(filePath)) {
        for (const name of collectExportedNames(file)) exportedNames.add(name);

        // ─── In-port unknown (D4, 2026-11-27) ─────────────────────────────
        //
        // An in-port whose method/call-signature parameter is `unknown`
        // accepts anything at the type level — re-opening, in the contract
        // itself, the hostile-input hole the generated codecs close in the
        // body. Same production-surface gate as the registry above: tests,
        // templates and co-located specs are not boundaries this repo owns.
        // Findings flow into `errors`, so the ratchet baselines them like
        // every other rule (fresh → exit 1, baselined → 0, corrupted
        // baseline → exit 2).
        for (const violation of checkInPortUnknown(file)) {
          errors.push(
            record(
              violation.rule,
              filePath,
              violation.specifier,
              violation.message,
            ),
          );
        }
      }

      const isTestDbl = isTestDoubleOrTest(filePath);

      if (isTestDbl) return;

      const ctxLayers = layout?.contexts?.[moduleName]?.layers;

      // About where the file is, not what it imports.
      const outside = ENFORCE_SOURCE_LAYERS
        ? checkSourceOutsideLayers({
            filePath,
            contextRoot: modulePath,
            contextName: moduleName,
            allowlist: linterConfig.source_outside_layers_allowlist,
            layerDirs: ctxLayers,
          })
        : null;
      if (outside) {
        errors.push(
          record(
            outside.rule,
            filePath,
            "",
            `Layout Violation in [${moduleName}]:\n  File: ${path.relative(ROOT_DIR, filePath)}\n  ${outside.detail}`,
          ),
        );
      }

      const fileLayer = ctxLayers
        ? resolveFileHexagonalLayer(filePath, {
            contextRootAbs: modulePath,
            layerDirs: ctxLayers,
            layerNames: LAYER_NAMES,
          })
        : filePath.includes(`/${DOMAIN_LAYER}/`)
          ? "domain"
          : filePath.includes(`/${APPLICATION_LAYER}/`)
            ? "application"
            : null;

      // An import declaration's findings are violations. The same finding for
      // another form of reference becomes one with `import_forms.enforce: true`;
      // until then it is reported only, so a project that is green today is
      // still green after upgrading.
      const reportedByImport = new Set<string>();
      const checkReference = ({
        form,
        specifier: moduleSpecifier,
        line,
        target,
      }: ModuleReference): void => {
        const report = (finding: ViolationRecord) => {
          const key = violationKey(finding);
          if (form === "import") {
            reportedByImport.add(key);
            errors.push(finding);
          } else if (!reportedByImport.has(key)) {
            otherForms.push({
              form,
              line,
              violation: {
                ...finding,
                message: `${finding.message}\n  Import form: ${form}, line ${line}`,
              },
            });
          }
        };

        const matchedScope =
          matchingImportScope(moduleSpecifier, importScopes) ?? SCOPE;

        const subpathResult = isSubpathViolation(
          moduleName,
          moduleSpecifier,
          matchedScope,
          linterConfig,
        );
        if (subpathResult?.violation) {
          const detail = describeSubpathViolation(
            moduleName,
            moduleSpecifier,
            subpathResult.subpathType,
            linterConfig,
          );
          const message =
            subpathResult.enforcement === "error"
              ? `Subpath Violation in [${moduleName}]:\n File: ${path.relative(ROOT_DIR, filePath)}\n ${detail}`
              : `Subpath Warning in [${moduleName}]:\n File: ${path.relative(ROOT_DIR, filePath)}\n ${detail}`;

          if (subpathResult.enforcement === "error") {
            report(
              record("subpath-convention", filePath, moduleSpecifier, message),
            );
          } else {
            warnings.push(message);
          }
          return;
        }

        const scopedImport = matchingImportScope(moduleSpecifier, importScopes);
        const unscopedCandidate = scopedImport
          ? null
          : unscopedContextImport(moduleSpecifier, contextNames);
        const resolvedImportPath = target()?.getFilePath();
        const unscopedImport =
          unscopedCandidate &&
          resolvedPathIsWorkspaceImport(resolvedImportPath, contextRoots)
            ? unscopedCandidate
            : null;
        const importedPkg = scopedImport
          ? resolveImportedWorkspace(
              moduleSpecifier,
              scopedImport,
              workspaceNames,
            )
          : unscopedImport;
        const crossPkgSpecifier = scopedImport
          ? moduleSpecifier
          : importedPkg
            ? `${SCOPE}/${importedPkg}`
            : null;
        const crossPkgScope = scopedImport ?? SCOPE;
        if (importedPkg && importedPkg !== moduleName && crossPkgSpecifier) {
          if (
            isCrossPackageViolation(
              moduleName,
              crossPkgSpecifier,
              importedPkg,
              crossPkgScope,
              linterConfig,
              manifestGrants,
            )
          ) {
            report(
              record(
                "cross-package-import",
                filePath,
                moduleSpecifier,
                `Boundary Violation in [${moduleName}]:
  File: ${path.relative(ROOT_DIR, filePath)}
  ${describeCrossPackageViolation(moduleName, moduleSpecifier, importedPkg, crossPkgScope, linterConfig, manifestGrants)}
              `.trim(),
              ),
            );
          }
        }

        if (fileLayer === "domain") {
          const allowed = getLayerAllowedImports(
            ctxLayers
              ? path.join(modulePath, "src", fileLayer, "__layout_probe__.ts")
              : filePath,
            layerRules,
            SCOPE,
          );
          const domainFinding = (detail: string, rule: string) =>
            record(
              rule,
              filePath,
              moduleSpecifier,
              `Domain Violation in [${moduleName}]:
  Domain file: ${path.relative(ROOT_DIR, filePath)}
  ${detail}`.trim(),
            );

          if (
            !moduleSpecifier.startsWith("@") &&
            (moduleSpecifier.startsWith(".") || moduleSpecifier.startsWith("/"))
          ) {
            // AUD-011 hole 1: a relative specifier used to be waved through as
            // "within same package". It is now resolved and classified — only a
            // target inside this file's own layer (or one the layer's
            // allowed_imports cover) stays legal.
            const crossLayer = checkCrossLayerRelativeImport({
              filePath,
              moduleSpecifier,
              sourceLayer: "domain",
              allowed,
              scope: SCOPE,
              workspacesDir,
              layerNames: LAYER_NAMES,
              contextRootAbs: modulePath,
              layerDirs: ctxLayers,
            });
            if (crossLayer) {
              report(domainFinding(crossLayer.detail, crossLayer.rule));
            }
          } else {
            const sourceFile = target();
            if (sourceFile) {
              const importPath = sourceFile.getFilePath();
              const isAllowed =
                importPathSatisfiesLayers(
                  importPath,
                  allowed,
                  SCOPE,
                  workspacesDir,
                ) || layoutTargetLayerAllowed(importPath, allowed);
              if (!isAllowed && !importPath.includes("/node_modules/")) {
                report(
                  domainFinding(
                    describeLayerImportViolation(
                      "domain",
                      moduleSpecifier,
                      allowed,
                    ),
                    "domain-layer-import",
                  ),
                );
              }
            }

            // AUD-011 holes 2 and 3. Neither resolves to an in-project source
            // file, so the check above can never see them: a builtin resolves to
            // nothing, an npm package into the excluded node_modules. A
            // co-located test file is exempt from these two rules alone.
            const isColocatedTest = isColocatedTestFile(filePath);
            const builtin = isColocatedTest
              ? undefined
              : checkNodeBuiltinInLayer("domain", moduleSpecifier);
            if (builtin) {
              report(domainFinding(builtin.detail, builtin.rule));
            } else if (!isColocatedTest && !scopedImport && !unscopedImport) {
              const npmPackage = checkNpmPackageInDomain({
                moduleSpecifier,
                contextName: moduleName,
                scope: SCOPE,
                allowlist: linterConfig.domain_package_allowlist,
              });
              if (npmPackage) {
                report(domainFinding(npmPackage.detail, npmPackage.rule));
              }
            }
          }
        }

        if (fileLayer === "application") {
          const allowed = getLayerAllowedImports(
            ctxLayers
              ? path.join(modulePath, "src", fileLayer, "__layout_probe__.ts")
              : filePath,
            layerRules,
            SCOPE,
          );
          const applicationFinding = (detail: string, rule: string) =>
            record(
              rule,
              filePath,
              moduleSpecifier,
              `Application Violation in [${moduleName}]:
  Application file: ${path.relative(ROOT_DIR, filePath)}
  ${detail}`.trim(),
            );

          // AUD-011 hole 1, application half: relative imports used to return
          // early as unconditionally allowed.
          if (
            moduleSpecifier.startsWith(".") ||
            moduleSpecifier.startsWith("/")
          ) {
            const crossLayer = checkCrossLayerRelativeImport({
              filePath,
              moduleSpecifier,
              sourceLayer: "application",
              allowed,
              scope: SCOPE,
              workspacesDir,
              contextRootAbs: modulePath,
              layerDirs: ctxLayers,
              // Deliberately NOT threading `isSharedKernelAllowed` here. That
              // flag short-circuits `${scope}/shared` to "allowed" for ANY
              // import path, which is sound for a package specifier (the grant
              // is "you may import the shared kernel") but vacuous for a
              // relative one: a relative path never resolves to another
              // workspace package's published entry point. Passing it would
              // make this rule a no-op for every project whose application
              // layer lists the shared kernel — i.e. all of them.
              layerNames: LAYER_NAMES,
            });
            if (crossLayer) {
              report(applicationFinding(crossLayer.detail, crossLayer.rule));
            }
            return;
          }

          // AUD-011 hole 2, application half. Hole 3 — npm packages — is
          // opt-in here: ADR-0054 §2c leaves them to the application layer.
          const isColocatedTest = isColocatedTestFile(filePath);
          const builtin = isColocatedTest
            ? undefined
            : checkNodeBuiltinInLayer("application", moduleSpecifier);
          if (builtin) {
            report(applicationFinding(builtin.detail, builtin.rule));
          }

          const sourceFile = target();
          if (
            ENFORCE_APPLICATION_PACKAGES &&
            !isColocatedTest &&
            !scopedImport &&
            !unscopedImport &&
            !isProjectSource(sourceFile)
          ) {
            const npmPackage = checkNpmPackageInApplication({
              moduleSpecifier,
              contextName: moduleName,
              scope: SCOPE,
              allowlist: linterConfig.application_package_allowlist,
            });
            if (npmPackage) {
              report(applicationFinding(npmPackage.detail, npmPackage.rule));
            }
          }
          if (sourceFile) {
            const importPath = sourceFile.getFilePath();
            const isAllowed =
              importPathSatisfiesLayers(
                importPath,
                allowed,
                SCOPE,
                workspacesDir,
                isSharedKernelAllowed(layerRules),
              ) || layoutTargetLayerAllowed(importPath, allowed);
            if (!isAllowed && !importPath.includes("/node_modules/")) {
              report(
                applicationFinding(
                  describeLayerImportViolation(
                    "application",
                    moduleSpecifier,
                    allowed,
                  ),
                  "application-layer-import",
                ),
              );
            }
          }
        }
      };

      file.getImportDeclarations().forEach((declaration) =>
        checkReference({
          form: "import",
          specifier: declaration.getModuleSpecifierValue(),
          line: declaration.getStartLineNumber(),
          target: () => declaration.getModuleSpecifierSourceFile(),
        }),
      );
      if (
        ENFORCE_DOMAIN_GLOBALS &&
        fileLayer === "domain" &&
        !isColocatedTestFile(filePath)
      ) {
        for (const { rule, specifier, detail } of checkDomGlobals(file)) {
          errors.push(
            record(
              rule,
              filePath,
              specifier,
              `Domain Violation in [${moduleName}]:\n  Domain file: ${path.relative(ROOT_DIR, filePath)}\n  ${detail}`,
            ),
          );
        }
      }
      const other = collectOtherReferences(file);
      other.references.forEach(checkReference);
      if (fileLayer === "domain") {
        const relative = toRelativePosix(filePath);
        other.computed.forEach((line) =>
          coverage.computedImports.push({ file: relative, line }),
        );
      }
    });

    moduleSourceFiles.forEach((file) => {
      const filePath = file.getFilePath();
      if (filePath.includes("/dist/") || filePath.includes("\\dist\\")) return;
      if (isIgnoredFile(filePath)) return;

      const fileText = file.getFullText();
      const markerViolation = checkUnexpectedMarker(
        filePath,
        fileText,
        linterConfig,
      );
      if (markerViolation) {
        const message = `[${moduleName}]\n File: ${path.relative(ROOT_DIR, filePath)}\n ${markerViolation.message}`;
        if (markerViolation.enforcement === "error") {
          errors.push(
            record("server-marker-unexpected", filePath, "", message),
          );
        } else {
          warnings.push(message);
        }
      }
    });

    // ─── Registry accuracy (ADR-0057) ──────────────────────────────────────
    //
    // Every `layers.*` entry this context declares must name a symbol the
    // context actually exports. ONE direction only: an exported symbol the
    // registry does not name is explicitly a non-defect (ADR-0057 §1 — "the
    // filesystem is the authoritative inventory"), so nothing is reported for
    // it. See context-declaration-violation.ts.
    //
    // This runs only for a context whose directory exists and whose files were
    // actually scanned — the early `return` above skips a context declared
    // before its package is scaffolded, which is the normal state of a freshly
    // generated repo, and `checkedModuleSourceFiles.length === 0` has already
    // aborted the run for a directory that exists but resolved nothing. A
    // declaration is therefore never failed on the strength of a scan that did
    // not happen.
    const declarationViolations = ENFORCE_CONTEXT_DECLARATIONS
      ? checkContextDeclarations({
          contextName: moduleName,
          declared: collectDeclaredElements(moduleInfo),
          exportedNames,
        })
      : [];
    for (const violation of declarationViolations) {
      const contextFile =
        CONTEXT_FILE_BY_NAME.get(moduleName) ?? toRelativePosix(MANIFEST_PATH);
      const message = `${violation.message}\n  File: ${contextFile}`;
      if (violation.enforcement === "error") {
        errors.push({
          rule: "context-declaration-drift",
          file: contextFile,
          specifier: violation.specifier,
          message,
        });
      } else {
        warnings.push(message);
      }
    }
  });

  // ─── Server Marker Backward Check (per-package) ───────────────────────────
  modules.forEach((moduleInfo) => {
    const moduleName = moduleInfo.name;
    const modulePath = contextRootAbs(moduleName);
    if (!fs.existsSync(modulePath)) return;

    const pkgJsonPath = path.join(modulePath, "package.json");
    const skipMarkerCheck = (reason: string) => {
      if (!linterConfig.subpath_conventions?.server?.require_marker) return;
      coverage.modulesSkipped.push({
        module: moduleName,
        check: "server-marker-missing",
        reason,
      });
    };
    if (!projectFiles.isFile(pkgJsonPath)) {
      skipMarkerCheck(`no ${toRelativePosix(pkgJsonPath)}`);
      return;
    }

    let packageJson: { name?: string; exports?: Record<string, unknown> };
    try {
      packageJson = JSON.parse(projectFiles.readText(pkgJsonPath));
    } catch {
      skipMarkerCheck(`${toRelativePosix(pkgJsonPath)} could not be parsed`);
      return;
    }

    const packageName =
      packageJson.name?.replace(`${SCOPE}/`, "") ?? moduleName;

    const markerViolation = checkMissingMarker(
      modulePath,
      packageName,
      packageJson.exports ?? {},
      linterConfig,
      projectFiles.readText,
      projectFiles.isFile,
    );
    if (markerViolation) {
      const message = `[${packageName}]\n File: ${path.relative(ROOT_DIR, markerViolation.filePath)}\n ${markerViolation.message}`;
      if (markerViolation.enforcement === "error") {
        errors.push(
          record(
            "server-marker-missing",
            markerViolation.filePath,
            "",
            message,
          ),
        );
      } else {
        warnings.push(message);
      }
    }
  });

  // ─── Required-communication check (positive cross-context enforcement) ────
  // For every declared cross_context edge, the transport ports the emitter is
  // contracted to produce must exist. This is the positive complement to the
  // Boundary Violation check above: a strict project with no transport at all
  // passes the negative check but fails here, so `required_communication` guards
  // real code instead of being advisory.
  const crossContextEdges = (
    manifest as { cross_context?: CrossContextEdgeInput[] }
  ).cross_context;
  const commViolations = checkRequiredCommunication(
    crossContextEdges,
    PKG_ROOT_PATH,
    (p) => fs.existsSync(p),
    { advisory: false },
  );
  for (const v of commViolations) {
    const message = `Required Communication Violation:\n ${v.message}`;
    if (v.enforcement === "warn") {
      warnings.push(message);
    } else {
      errors.push({
        rule: "required-communication",
        file: v.missingPort,
        specifier: v.transport,
        message,
      });
    }
  }

  for (const { violation } of otherForms) {
    if (ENFORCE_IMPORT_FORMS) errors.push(violation);
    else {
      warnings.push(
        `Not enforced (import_forms.enforce is off): ${violation.message}`,
      );
    }
  }

  if (warnings.length > 0) {
    // Header widened from "Subpath convention warnings": this channel already
    // carried server-marker warnings too, and now also carries advisory
    // context-declaration drift. Naming only one producer mislabels the rest.
    logger.warn("Warnings (enforcement: warn):");
    warnings.forEach((w) => logger.warn(` - ${w}`));
  }

  return { errors, filesScanned, coverage };
}

// ─── Ratchet reporting ──────────────────────────────────────────────────────

/** `--pr-diff`: what this change's rules permit that the base's did not. */
interface RulesLoosened {
  /**
   * False means the rule files were not compared, so a list without them says
   * nothing. Baseline entries are compared separately and may still be listed.
   */
  compared: boolean;
  reason: string | null;
  entries: RuleLoosening[];
}

/** Why the rules could not be compared. Fatal only when the caller asked for a verdict. */
function rulesNotCompared(baseRef: string, message: string): RulesLoosened {
  if (FAIL_ON_LOOSENED) {
    logger.error(
      `FATAL ERROR: --fail-on-loosened could not compare the architecture rules with ${baseRef}`,
    );
    logger.error(`  ${message}`);
    logger.error("  Refusing to pass a comparison that never ran.");
    process.exit(EXIT_COULD_NOT_RUN);
  }
  // Without the flag the comparison only reports. Stopping here would also
  // block the change that repairs a broken rule file.
  return {
    compared: false,
    reason: `could not read the rules at ${baseRef}: ${message}`,
    entries: [],
  };
}

async function compareRulesWithBase(baseRef: string): Promise<RulesLoosened> {
  const base = await readBaseRules(
    ROOT_DIR,
    baseRef,
    toRelativePosix(MANIFEST_PATH),
  );
  if (base.kind === "error") return rulesNotCompared(baseRef, base.message);
  if (base.kind === "absent") {
    return {
      compared: false,
      reason: `no architecture manifest at ${baseRef}, so there were no rules to loosen`,
      entries: [],
    };
  }
  return {
    compared: true,
    reason: null,
    entries: classifyRulesLoosened({
      base: base.rules,
      head: { manifest, linterConfig, layerRules, layout },
      pathExists: (relative) => fs.existsSync(path.join(ROOT_DIR, relative)),
    }),
  };
}

/**
 * Apply the ratchet and decide the exit code.
 *
 * Only violations ABSENT from the baseline fail the run. Baselined ones are
 * counted, and stale entries (a baselined violation that no longer reproduces)
 * are named so the PR that fixed them can delete its own lines — the ADR-0054
 * burn-down discipline. Stale entries do not fail: the file is monotone-
 * decreasing by review, and failing here would block the very PR that fixed
 * something until it also re-ran the tool.
 */
async function reportAndExit(
  violations: ViolationRecord[],
  filesScanned: number,
  coverage: ScanCoverage,
  /** Every finding of the scan. Differs from `violations` under `--staged`. */
  allViolations: ViolationRecord[],
): Promise<void> {
  const { fresh, baselined, expired } = partitionAgainstBaseline(
    violations,
    baselineEntries,
  );
  // Judged on the whole scan: an entry whose finding sits in an unstaged file
  // still reproduces, and must not be named as one to delete.
  const { stale } = partitionAgainstBaseline(allViolations, baselineEntries);

  let introduced: ViolationRecord[] = [];
  let baselineGrowth: BaselineEntry[] = [];
  let comparedRef: string | null = null;
  let rulesLoosened: RulesLoosened = {
    compared: false,
    reason: "run without --pr-diff",
    entries: [],
  };

  if (PR_DIFF) {
    const baseRef = resolveBaseRef(baseRefArg);
    if (!baseRef) {
      logger.error(
        "FATAL ERROR: --pr-diff requires --base-ref or GITHUB_BASE_REF. Refusing to report a clean per-PR diff that never ran.",
      );
      process.exit(EXIT_COULD_NOT_RUN);
    } else {
      const baselineRel = path
        .relative(ROOT_DIR, BASELINE_PATH)
        .split(path.sep)
        .join("/");
      const shown = showFileAtRef(ROOT_DIR, baseRef, baselineRel);
      if (shown.kind === "error") {
        logger.error(
          `FATAL ERROR: could not read base-ref baseline at ${baseRef}:${baselineRel}`,
        );
        logger.error(`  ${shown.message}`);
        process.exit(EXIT_COULD_NOT_RUN);
      }
      let baseBaseline: BaselineEntry[] = [];
      try {
        baseBaseline = parseBaseBaselineText(
          shown.kind === "ok" ? shown.text : null,
        );
      } catch (e) {
        logger.error(
          `FATAL ERROR: base-ref baseline at ${baseRef}:${baselineRel} could not be parsed.`,
        );
        logger.error(`  ${(e as Error).message}`);
        process.exit(EXIT_COULD_NOT_RUN);
      }
      let renameOutput: string;
      try {
        renameOutput = renameNameStatus(ROOT_DIR, baseRef);
      } catch (e) {
        logger.error(`FATAL ERROR: ${(e as Error).message}`);
        process.exit(EXIT_COULD_NOT_RUN);
      }
      const renames = parseRenameNameStatus(renameOutput);
      const pr = computePrDiff({
        currentViolations: violations,
        currentBaseline: baselineEntries,
        baseBaseline,
        renames,
      });
      comparedRef = baseRef;
      introduced = pr.introduced;
      baselineGrowth = pr.baselineGrowth;
      rulesLoosened = await compareRulesWithBase(baseRef);
      rulesLoosened.entries.push(
        ...classifyBaselineLoosened(
          pr.remappedBase,
          baselineEntries,
          baselineRel,
        ),
      );
      if (renames.length > 0) {
        logger.info(
          `Ratchet --pr-diff: remapped ${renames.length} rename(s) against ${baseRef}.`,
        );
      }
    }
  }

  if (commentFileArg) {
    const body = formatPrComment({
      introduced,
      baselineGrowth,
      expired,
      // Added baseline entries have a section of their own.
      loosened: rulesLoosened.entries.filter(
        (l) => l.kind !== "baseline-growth" || l.change !== "entry added",
      ),
    });
    fs.writeFileSync(commentFileArg, body ?? "", "utf8");
  }

  const hiddenFiles = new Set(
    [...coverage.hiddenByPattern.values()].flatMap((files) => [...files]),
  );
  const assumptions = buildVerdictAssumptions({
    coverage: STAGED ? "partial" : "full",
    scope: SCOPE,
    linterConfig,
    layerRules,
    applicationLayer: APPLICATION_LAYER,
    baseRef: { compared: comparedRef !== null, ref: comparedRef },
    baselined,
    baselineEntries,
    ruleFilesMissing,
    modulesSkipped: coverage.modulesSkipped,
    moduleRootsMissing: coverage.moduleRootsMissing,
    computedImports: coverage.computedImports,
    ignoredPaths: [...coverage.hiddenByPattern].map(([pattern, files]) => ({
      pattern,
      filesHidden: files.size,
    })),
    filesHidden: hiddenFiles.size,
    applications: (manifest.apps ?? []).flatMap((app) =>
      typeof app?.name === "string" ? [app.name] : [],
    ),
    strict: STRICT_ASSUMPTIONS,
  });

  if (JSON_MODE) {
    process.stdout.write(
      `${JSON.stringify({
        schemaVersion: LINT_JSON_SCHEMA_VERSION,
        fresh,
        baselined,
        stale,
        expired,
        introduced,
        baselineGrowth,
        // --json builds its logger as createConsoleLogger(quiet), so the
        // human "Files scanned: N" line is never emitted in this mode. A
        // consumer that captures --json therefore had no way to learn the
        // count, and `hexagen scan`'s envelope reported filesScanned: null
        // for every run that read findings. Carrying it in the payload is
        // the only way a machine reader can see it.
        filesScanned,
        // What the verdict rests on. Additive (ADR-0072 §4).
        assumptions,
        rulesLoosened,
        importForms: {
          enforced: ENFORCE_IMPORT_FORMS,
          findings: coverage.otherForms.map(({ form, line, violation }) => ({
            form,
            line,
            ...violation,
          })),
        },
      })}\n`,
    );
  }

  // RI-1.3: one line, every run, including zeros. A missing "0 stale"
  // is how drift hid in the job log when only non-zero buckets printed.
  logger.info(
    `Ratchet: ${baselined.length} suppressed / ${stale.length} stale / ${fresh.length} fresh (${path.relative(ROOT_DIR, BASELINE_PATH)})`,
  );

  logger.info(
    `Assumptions: ${assumptions.summary}${SHOW_ASSUMPTIONS ? "" : " (details: --assumptions)"}`,
  );
  if (SHOW_ASSUMPTIONS) {
    formatAssumptionDetails(assumptions).forEach((line) => logger.info(line));
  }

  if (stale.length > 0) {
    logger.warn(
      `Ratchet: ${stale.length} baseline ${stale.length === 1 ? "entry no longer reproduces" : "entries no longer reproduce"} — delete them from ${path.relative(ROOT_DIR, BASELINE_PATH)}:`,
    );
    stale.forEach((entry) =>
      logger.warn(
        ` - ${entry.rule} ${entry.file}${entry.specifier ? ` (${entry.specifier})` : ""}`,
      ),
    );
  }

  if (expired.length > 0) {
    logger.error(
      `Ratchet: ${expired.length} expired suppression${expired.length === 1 ? "" : "s"} — remove or renew them:`,
    );
    expired.forEach((entry) =>
      logger.error(
        ` - ${entry.rule} ${entry.file}${entry.specifier ? ` (${entry.specifier})` : ""} expired ${entry.expires}${entry.reason ? ` — ${entry.reason}` : ""}`,
      ),
    );
  }

  if (baselineGrowth.length > 0) {
    logger.error(
      `Ratchet: baseline grew by ${baselineGrowth.length} ${baselineGrowth.length === 1 ? "entry" : "entries"} against the base branch. The baseline may only shrink:`,
    );
    baselineGrowth.forEach((entry) =>
      logger.error(
        ` - ${entry.rule} ${entry.file}${entry.specifier ? ` (${entry.specifier})` : ""}`,
      ),
    );
  }

  const failOnLoosened = FAIL_ON_LOOSENED && rulesLoosened.entries.length > 0;
  if (rulesLoosened.entries.length > 0) {
    const print = (message: string) =>
      failOnLoosened ? logger.error(message) : logger.warn(message);
    print(
      `Rules loosened: ${rulesLoosened.entries.length} against ${comparedRef}. Not violations: this change alters what the rules permit.`,
    );
    rulesLoosened.entries.forEach((l) =>
      print(` - [${l.kind}] ${l.subject}: ${l.change} (${l.source})`),
    );
  } else if (rulesLoosened.compared) {
    logger.info(`Rules loosened: 0 against ${comparedRef}.`);
  }
  if (PR_DIFF && !rulesLoosened.compared) {
    logger.warn(`Rules loosened: not compared (${rulesLoosened.reason}).`);
  }

  // Before the violation banner: readers of stderr take everything after it as
  // part of the violation list.
  if (assumptions.strict.failures > 0) {
    logger.error(
      `--strict-assumptions: ${assumptions.strict.failures} ${assumptions.strict.failures === 1 ? "assumption does" : "assumptions do"} not hold:`,
    );
    formatStrictFailures(assumptions).forEach((line) =>
      logger.error(` - ${line}`),
    );
  }

  // Said on a failing run too, so before the banner for the same reason.
  if (STAGED) {
    logger.info(
      "Partial check, no verdict: --staged reports findings on staged files only. Run without --staged for the whole tree.",
    );
  }

  if (fresh.length > 0) {
    logger.error("Architectural Integrity Check Failed. Found violations:");
    fresh.forEach((e) => logger.error(` - ${e.message}`));
    if (baselineEntries.length > 0) {
      logger.error(
        "These are NEW violations, measured against the committed baseline. The baseline may only shrink — fix the violation instead of adding an entry.",
      );
    }
  }

  if (
    fresh.length > 0 ||
    expired.length > 0 ||
    baselineGrowth.length > 0 ||
    assumptions.strict.failures > 0 ||
    failOnLoosened
  ) {
    process.exit(1);
  }

  if (STAGED) return;

  // Name what was actually checked (RCA #8: the old blanket "compliant
  // with manifest.yaml" claimed manifest governance the linter didn't do).
  // Never claim a check that did not run (RCA #8). The declaration rule is
  // opt-in, so it is named only when linter-config.yaml turned it on.
  logger.info(
    "Architecture is compliant. Checked: cross-context imports (manifest depends_on + shared-kernel types + linter-config), layer rules (incl. cross-layer relative imports, node builtins in domain/application, npm packages in domain" +
      (ENFORCE_APPLICATION_PACKAGES ? " and application" : "") +
      "), subpath conventions, server markers, required communication, in-port unknown check" +
      (ENFORCE_DOMAIN_GLOBALS ? ", browser globals in domain" : "") +
      (ENFORCE_SOURCE_LAYERS ? ", source files outside the layers" : "") +
      (ENFORCE_CONTEXT_DECLARATIONS
        ? ", context-declaration accuracy (declared ports/adapters name an exported symbol)."
        : "."),
  );
}

function abortIfVacuous(filesScanned: number): void {
  logger.info(`Files scanned: ${filesScanned}`);
  if (filesScanned > 0) return;
  logger.error("FATAL ERROR: Zero resolvable source files were scanned.");
  logger.error(
    "  The linter did not check any code — this is not a pass. Check that context directories exist, tsconfig includes them, and layout.yaml roots are correct.",
  );
  process.exit(EXIT_COULD_NOT_RUN);
}

/** `--update-baseline`: rewrite the file from this run, then exit 0. */
function writeBaseline(violations: ViolationRecord[]): void {
  let previous: BaselineEntry[] = [];
  if (fs.existsSync(BASELINE_PATH)) {
    try {
      previous = parseBaseline(projectFiles.readText(BASELINE_PATH)).entries;
    } catch (e) {
      logger.error(
        `FATAL ERROR: --update-baseline could not parse ${BASELINE_PATH}`,
      );
      logger.error(`  ${(e as Error).message}`);
      process.exit(EXIT_COULD_NOT_RUN);
    }
  }
  const merged = mergeSuppressionMetadata(violations, previous);
  try {
    fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
    fs.writeFileSync(BASELINE_PATH, serializeBaseline(merged), "utf8");
  } catch (e) {
    logger.error(
      `FATAL ERROR: --update-baseline could not write ${BASELINE_PATH}`,
    );
    logger.error(`  ${(e as Error).message}`);
    process.exit(EXIT_COULD_NOT_RUN);
  }
  logger.info(
    `Wrote ${merged.length} violation(s) to ${path.relative(ROOT_DIR, BASELINE_PATH)}. Review the diff: this file may only shrink.`,
  );
}

// ─── Entry Point ────────────────────────────────────────────────────────────

logger.info("Running Architectural Integrity Linter...");
logger.info(`Project root: ${ROOT_DIR}`);
logger.info(`Scope: ${SCOPE}`);
const integrity = checkArchitecturalIntegrity();
const filesScanned = integrity.filesScanned;
const allViolations = integrity.errors;
let foundViolations = allViolations;
abortIfVacuous(filesScanned);
if (STAGED) {
  let staged: string[];
  try {
    staged = stagedFiles(ROOT_DIR);
  } catch (e) {
    logger.error(`FATAL ERROR: ${(e as Error).message}`);
    process.exit(EXIT_COULD_NOT_RUN);
  }
  const stagedSet = new Set(staged);
  foundViolations = foundViolations.filter((v) => stagedSet.has(v.file));
  logger.info(
    `Ratchet --staged: ${staged.length} staged path(s), ${foundViolations.length} finding(s) on staged files.`,
  );
}
if (UPDATE_BASELINE) {
  writeBaseline(foundViolations);
} else {
  await reportAndExit(
    foundViolations,
    filesScanned,
    integrity.coverage,
    allViolations,
  );
}
