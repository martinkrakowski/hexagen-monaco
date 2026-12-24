/**
 * Did a change loosen the rules it is judged by?
 *
 * A lint run answers "does the tree comply with the rules as they are now". When
 * the same change also edits the rules, that answer says nothing about the edit.
 * This module compares two rule sets, the base's and the head's, and names what
 * the head permits that the base did not. It is not a violation list: a new
 * dependency is ordinary work, and the point is only that a reviewer sees it.
 *
 * The comparison is by EFFECT, not by text. Entries are compared through the
 * same semantics the linter applies (patterns cover sub-patterns, `*` covers
 * every context, `cannot_import` beats a grant, an absent key means its
 * default), so reordering, tightening, and moving a grant from one list to
 * another report nothing.
 *
 * Pure: no filesystem, no git, no `process.*`. Reading the base ref is
 * `base-rules.ts`; the CLI joins the two.
 */
import type { LayerRules } from "./layer-import-violation.js";
import {
  getLayerAllowedImports,
  isSharedKernelAllowed,
} from "./layer-import-violation.js";
import {
  DEFAULT_LAYER_NAMES,
  resolveFileHexagonalLayer,
} from "./layer-purity-violation.js";
import { matchesIgnorePattern } from "./layout-config.js";
import { violationKey, type BaselineEntry } from "./ratchet-baseline.js";
import { resolveLintScope } from "./resolve-scope.js";
import {
  checkSourceOutsideLayers,
  type SourceOutsideLayersAllowlistEntry,
} from "./source-outside-layers-violation.js";
import { asList, asMapping, strings } from "./untyped-config.js";

export type LooseningKind =
  /** An exception was added or widened. */
  | "allow-list"
  /** A rule was turned off, downgraded, or no longer applies somewhere. */
  | "rule-off"
  /** A layer or a context may depend on something it could not before. */
  | "edge-permitted"
  /** Files that were evaluated no longer are. */
  | "path-excluded"
  /** The baseline accepts more, or accepts it for longer. */
  | "baseline-growth";

export interface RuleLoosening {
  kind: LooseningKind;
  /** Repo-relative file that holds the rule. */
  source: string;
  /** What the rule governs: a context, a layer, a path, a rule id. */
  subject: string;
  /** What is permitted now that was not. */
  change: string;
}

/**
 * The rules in force at one point in history, as loaded. The fields are
 * `unknown` because the config files are untyped YAML; the classifier reads
 * them tolerantly, and an absent file is `undefined` (defaults apply).
 */
export interface RuleSet {
  /** The merged manifest. */
  manifest: unknown;
  linterConfig?: unknown;
  layerRules?: unknown;
  layout?: unknown;
}

export interface RuleComparison {
  base: RuleSet;
  head: RuleSet;
  /**
   * Whether a repo-relative path exists at the head. A context whose directory
   * was deleted with it is a removal, not an exclusion. Defaults to true.
   */
  pathExists?: (relativePath: string) => boolean;
}

const MANIFEST = ".architecture/manifest.yaml";
const LINTER_CONFIG = ".architecture/invariants/linter-config.yaml";
const LAYER_RULES = ".architecture/invariants/layer-rules.yaml";
const LAYOUT = ".architecture/layout.yaml";
const BASELINE = ".architecture/arch-lint-baseline.json";

/** Stands for the project's own scope, so renaming the scope loosens nothing. */
const OWN_SCOPE = "@<scope>";

interface PackageRule {
  allowed: string[];
  denied: Set<string>;
}

interface ContextView {
  name: string;
  dependsOn: string[];
  root: string;
}

/** One rule set, read once into the shapes the comparisons need. */
interface RuleView {
  scope: string;
  contexts: Map<string, ContextView>;
  sharedKernels: Set<string>;
  whitelist: string[];
  packageRules: Map<string, PackageRule>;
  config: Record<string, unknown>;
  layerRules: LayerRules;
  layout: Record<string, unknown>;
  requiredTransports: Map<string, { consumer: string; provider: string }>;
}

function normalizePath(raw: string): string {
  return raw
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s !== "" && s !== ".")
    .join("/");
}

/** First non-app workspace glob's directory, as the CLI resolves it. */
export function resolveWorkspacesDir(manifest: unknown): string {
  const globs = strings(asMapping(asMapping(manifest).monorepo).workspaces);
  const match = globs.find((w) => w.includes("/*") && !w.includes("apps/"));
  return match ? (match.split("/")[0] ?? "packages") : "packages";
}

function readLayerRules(raw: unknown): LayerRules {
  const source = asMapping(raw);
  const layers: NonNullable<LayerRules["layers"]> = {};
  for (const [name, def] of Object.entries(asMapping(source.layers))) {
    const allowed = asMapping(def).allowed_imports;
    layers[name] = {
      access_rule: "",
      ...(allowed === undefined ? {} : { allowed_imports: strings(allowed) }),
    };
  }
  const kernel = asMapping(source.shared_kernel).allowed_in_all_layers;
  return {
    ...(source.layers === undefined ? {} : { layers }),
    ...(typeof kernel === "boolean"
      ? { shared_kernel: { package: "", allowed_in_all_layers: kernel } }
      : {}),
  };
}

function view(rules: RuleSet): RuleView {
  const manifest = asMapping(rules.manifest);
  const scope = `@${resolveLintScope(manifest)}`;
  const own = (pattern: string) =>
    pattern.startsWith(`${scope}/`)
      ? OWN_SCOPE + pattern.slice(scope.length)
      : pattern;
  const layout = asMapping(rules.layout);
  const mappedContexts = asMapping(layout.contexts);
  const workspacesDir = resolveWorkspacesDir(manifest);

  const contexts = new Map<string, ContextView>();
  const sharedKernels = new Set<string>();
  for (const raw of asList(manifest.bounded_contexts)) {
    const { name, type, depends_on: dependsOn } = asMapping(raw);
    if (typeof name !== "string") continue;
    const root = asMapping(mappedContexts[name]).root;
    contexts.set(name, {
      name,
      dependsOn: strings(dependsOn),
      root: normalizePath(
        typeof root === "string" ? root : `${workspacesDir}/${name}`,
      ),
    });
    if (type === "shared-kernel") sharedKernels.add(name);
  }

  const config = asMapping(rules.linterConfig);
  const packageRules = new Map<string, PackageRule>();
  for (const raw of asList(config.package_rules)) {
    const rule = asMapping(raw);
    // The linter applies the first rule of a name.
    if (typeof rule.name !== "string" || packageRules.has(rule.name)) continue;
    packageRules.set(rule.name, {
      // `restricted_to` permits exactly what it lists, so it is a grant too.
      allowed: [
        ...strings(rule.allowed_imports),
        ...strings(rule.restricted_to),
      ].map(own),
      denied: new Set(strings(rule.cannot_import)),
    });
  }

  const requiredTransports: RuleView["requiredTransports"] = new Map();
  for (const raw of asList(manifest.cross_context)) {
    const { consumer, provider, transport } = asMapping(raw);
    if (typeof consumer !== "string" || typeof provider !== "string") continue;
    if (transport !== "event-bus" && transport !== "network") continue;
    requiredTransports.set(`${consumer} -> ${provider} (${transport})`, {
      consumer,
      provider,
    });
  }

  return {
    scope,
    contexts,
    sharedKernels,
    whitelist: (config.global_whitelist === undefined
      ? [`${scope}/shared`]
      : strings(config.global_whitelist)
    ).map(own),
    packageRules,
    config,
    layerRules: readLayerRules(rules.layerRules),
    layout,
    requiredTransports,
  };
}

/** Does `base` permit everything `head` does? `/**` globs and exact entries. */
function covers(base: string, head: string, exactOnly: boolean): boolean {
  if (base.endsWith("/**")) return head.startsWith(base.slice(0, -2));
  return head === base || (!exactOnly && head.startsWith(`${base}/`));
}

function whitelisted(v: RuleView, pattern: string): boolean {
  return v.whitelist.some((entry) => covers(entry, pattern, true));
}

/** Bounded context a scoped pattern points into. */
function contextOf(pattern: string): string | null {
  const [scope, name] = pattern.split("/");
  return scope === OWN_SCOPE && name ? name : null;
}

const ownPackage = (name: string) => `${OWN_SCOPE}/${name}`;

/** The cross-context ladder (ADR-0043), applied to a pattern. */
function permits(v: RuleView, from: string, pattern: string): boolean {
  if (whitelisted(v, pattern)) return true;
  const target = contextOf(pattern);
  const rule = v.packageRules.get(from);
  if (target !== null) {
    if (rule?.denied.has(target)) return false;
    if (v.sharedKernels.has(target)) return true;
    if (v.contexts.get(from)?.dependsOn.includes(target)) return true;
  }
  return (rule?.allowed ?? []).some((entry) => covers(entry, pattern, false));
}

type Report = (
  kind: LooseningKind,
  source: string,
  subject: string,
  change: string,
) => void;

function compareCrossContext(base: RuleView, head: RuleView, report: Report) {
  const show = (pattern: string) => pattern.replace(OWN_SCOPE, head.scope);

  for (const pattern of head.whitelist) {
    if (whitelisted(base, pattern)) continue;
    report(
      "allow-list",
      LINTER_CONFIG,
      "every context",
      `global_whitelist permits ${show(pattern)}`,
    );
  }

  const newKernels = new Set<string>();
  for (const kernel of head.sharedKernels) {
    if (base.sharedKernels.has(kernel)) continue;
    if (whitelisted(base, `${ownPackage(kernel)}/**`)) continue;
    newKernels.add(kernel);
    report(
      "edge-permitted",
      MANIFEST,
      "every context",
      `may import ${kernel} (type: shared-kernel)`,
    );
  }

  for (const from of new Set([
    ...head.contexts.keys(),
    ...head.packageRules.keys(),
  ])) {
    const denialsLifted = new Set<string>();
    for (const target of base.packageRules.get(from)?.denied ?? []) {
      const pattern = ownPackage(target);
      if (permits(base, from, pattern) || !permits(head, from, pattern)) {
        continue;
      }
      denialsLifted.add(target);
      report(
        "rule-off",
        LINTER_CONFIG,
        from,
        `cannot_import no longer denies ${target}`,
      );
    }

    const grant = (
      kind: LooseningKind,
      source: string,
      pattern: string,
      change: string,
    ) => {
      const target = contextOf(pattern);
      if (target === from) return;
      if (target !== null) {
        if (denialsLifted.has(target)) return;
        if (newKernels.has(target)) return;
      }
      if (!permits(head, from, pattern) || permits(base, from, pattern)) return;
      report(kind, source, from, change);
    };
    for (const target of head.contexts.get(from)?.dependsOn ?? []) {
      grant(
        "edge-permitted",
        MANIFEST,
        ownPackage(target),
        `depends_on permits ${target}`,
      );
    }
    for (const pattern of head.packageRules.get(from)?.allowed ?? []) {
      grant(
        "allow-list",
        LINTER_CONFIG,
        pattern,
        `package_rules permits ${show(pattern)}`,
      );
    }
  }

  for (const [edge, { consumer, provider }] of base.requiredTransports) {
    if (head.requiredTransports.has(edge)) continue;
    if (!head.contexts.has(consumer) || !head.contexts.has(provider)) continue;
    report("rule-off", MANIFEST, edge, "required transport is not checked");
  }
}

function packageGrants(v: RuleView, list: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const raw of asList(v.config[list])) {
    const entry = asMapping(raw);
    if (typeof entry.package !== "string") continue;
    const packages = out.get(entry.package) ?? new Set<string>();
    strings(entry.allowed_packages).forEach((p) => packages.add(p));
    out.set(entry.package, packages);
  }
  return out;
}

const enforced = (v: RuleView, key: string) =>
  asMapping(v.config[key]).enforce === true;

function comparePackageGrants(
  base: RuleView,
  head: RuleView,
  layer: "domain" | "application",
  report: Report,
) {
  const list = `${layer}_package_allowlist`;
  const accepted = packageGrants(base, list);
  for (const [context, packages] of packageGrants(head, list)) {
    for (const name of packages) {
      if (accepted.get(context)?.has(name) || accepted.get("*")?.has(name)) {
        continue;
      }
      report(
        "allow-list",
        LINTER_CONFIG,
        context === "*" ? "every context" : context,
        `${list} permits ${name} in the ${layer} layer`,
      );
    }
  }
}

const SOURCE_LIST = "source_outside_layers_allowlist";

function mappedLayers(v: RuleView, context: string): Record<string, string[]> {
  const { layers } = asMapping(asMapping(v.layout.contexts)[context]);
  return Object.fromEntries(
    Object.entries(asMapping(layers)).map(([name, d]) => [name, strings(d)]),
  );
}

/** Whether `source-outside-layers`, under these rules, reports this file. */
function reportsSource(
  v: RuleView,
  context: string,
  file: string,
  allowlist: unknown = v.config[SOURCE_LIST],
): boolean {
  const found = checkSourceOutsideLayers({
    filePath: `/${file}`,
    contextRoot: "/",
    contextName: context,
    allowlist: allowlist as SourceOutsideLayersAllowlistEntry[],
    layerDirs: mappedLayers(v, context),
  });
  return found !== null;
}

/** Files the base reported and the head, by either means, does not. */
function compareSourceExceptions(
  base: RuleView,
  head: RuleView,
  report: Report,
) {
  for (const raw of asList(head.config[SOURCE_LIST])) {
    const { package: context, allowed_files: files } = asMapping(raw);
    if (typeof context !== "string") continue;
    for (const name of strings(files)) {
      if (!reportsSource(base, context, `src/${name}`)) continue;
      report(
        "allow-list",
        LINTER_CONFIG,
        context === "*" ? "every context" : context,
        `${SOURCE_LIST} permits ${name} directly under src/`,
      );
    }
  }

  for (const context of Object.keys(asMapping(head.layout.contexts))) {
    if (!head.contexts.has(context)) continue;
    for (const raw of Object.values(mappedLayers(head, context)).flat()) {
      const dir = normalizePath(raw);
      const whole = dir === "src";
      if (!whole && !/^src\/[^/]+$/.test(dir)) continue;
      // A context the base does not have had no files to report.
      if (whole && !base.contexts.has(context)) continue;
      const file = whole ? "src/probe.ts" : dir;
      // A spelling the rule does not match exempts nothing.
      if (reportsSource(head, context, file)) continue;
      // `src` as a whole takes every file, whatever the base listed by name.
      if (!reportsSource(base, context, file, whole ? [] : undefined)) continue;
      report(
        "rule-off",
        LAYOUT,
        `${context}: ${dir}`,
        "source-outside-layers no longer reports it",
      );
    }
  }
}

function compareLinterConfig(base: RuleView, head: RuleView, report: Report) {
  comparePackageGrants(base, head, "domain", report);
  // While the opt-in rule is off everything is permitted, so an entry loosens
  // only where the rule runs on both sides.
  if (
    enforced(base, "application_packages") &&
    enforced(head, "application_packages")
  ) {
    comparePackageGrants(base, head, "application", report);
  }
  if (
    enforced(base, "source_outside_layers") &&
    enforced(head, "source_outside_layers")
  ) {
    compareSourceExceptions(base, head, report);
  }

  for (const [key, rule] of [
    ["context_declarations", "context-declaration-drift"],
    ["import_forms", "import rules on forms other than import declarations"],
    ["application_packages", "npm-package-in-application"],
    ["domain_globals", "dom-global-in-domain"],
    ["source_outside_layers", "source-outside-layers"],
  ] as const) {
    if (enforced(base, key) && !enforced(head, key)) {
      report(
        "rule-off",
        LINTER_CONFIG,
        rule,
        `${key}.enforce is no longer true`,
      );
    }
  }

  const testsExempt = (v: RuleView) =>
    Boolean(
      asMapping(v.config.test_double_rules).allowed_cross_package_imports,
    );
  if (!testsExempt(base) && testsExempt(head)) {
    report(
      "path-excluded",
      LINTER_CONFIG,
      "__tests__/",
      "imports in test directories are not checked",
    );
  }

  for (const kind of ["server", "client"] as const) {
    const before = asMapping(base.config.subpath_conventions)[kind];
    const after = asMapping(head.config.subpath_conventions)[kind];
    if (!before) continue;
    const was = asMapping(before);
    const is = asMapping(after);
    const rule = `subpath-convention (${kind})`;
    if (was.require_marker && !is.require_marker && kind === "server") {
      report(
        "rule-off",
        LINTER_CONFIG,
        "server-marker",
        "require_marker is no longer set",
      );
    }
    if (!after) {
      report("rule-off", LINTER_CONFIG, rule, "the convention was removed");
      continue;
    }
    if (was.enforcement === "error" && is.enforcement !== "error") {
      report(
        "rule-off",
        LINTER_CONFIG,
        rule,
        "enforcement went from error to a warning",
      );
    }
    const consumers = new Set(strings(was.allowed_consumers));
    for (const consumer of strings(is.allowed_consumers)) {
      if (consumers.has(consumer)) continue;
      report("allow-list", LINTER_CONFIG, rule, `permits ${consumer}`);
    }
    if (kind === "server" && was.require_marker && is.require_marker) {
      const names = (raw: unknown) =>
        asList(raw).flatMap((e) => strings([asMapping(e).package]));
      const excluded = new Set(names(was.marker_exclusions));
      for (const name of names(is.marker_exclusions)) {
        if (excluded.has(name)) continue;
        report(
          "allow-list",
          LINTER_CONFIG,
          "server-marker",
          `marker_exclusions exempts ${name}`,
        );
      }
    }
  }
}

/** A layer token as `importPathSatisfiesLayers` reads it. */
function tokenIdentity(token: string): string {
  return token.startsWith("@")
    ? `package ${token.split("/")[1] ?? ""}`
    : `layer ${token}`;
}

/** Directory names the domain and application rules apply to, by default. */
function roleDirectories(layout: Record<string, unknown>): {
  domain: string;
  application: string;
} {
  const layers = strings(layout.layers);
  if (layers.length === 0) {
    return { domain: "domain", application: "application" };
  }
  return {
    domain: layers.includes("domain") ? "domain" : layers[0]!,
    application: layers.includes("application")
      ? "application"
      : (layers[1] ?? "application"),
  };
}

function layerNames(v: RuleView): string[] {
  return [
    ...new Set([
      ...DEFAULT_LAYER_NAMES,
      ...Object.keys(v.layerRules.layers ?? {}).filter((n) => !n.includes("/")),
      ...strings(v.layout.layers),
    ]),
  ];
}

const PROBE_ROOT = "/repo/packages/probe";

/** Which layer's rules hold a file, the way the CLI decides it. */
function heldAs(v: RuleView, context: string | null, file: string) {
  const mapped =
    context === null
      ? undefined
      : asMapping(asMapping(v.layout.contexts)[context]).layers;
  if (mapped !== undefined) {
    const dirs = Object.fromEntries(
      Object.entries(asMapping(mapped)).map(([k, d]) => [k, strings(d)]),
    );
    const layer = resolveFileHexagonalLayer(`${PROBE_ROOT}/${file}`, {
      contextRootAbs: PROBE_ROOT,
      layerDirs: dirs,
      layerNames: layerNames(v),
    });
    return layer === "domain" || layer === "application" ? layer : null;
  }
  const roles = roleDirectories(v.layout);
  if (`/${file}`.includes(`/${roles.domain}/`)) return "domain";
  if (`/${file}`.includes(`/${roles.application}/`)) return "application";
  return null;
}

function compareLayers(base: RuleView, head: RuleView, report: Report) {
  // 1. What each layer may import.
  const baseKeys = Object.keys(base.layerRules.layers ?? {});
  const headKeys = Object.keys(head.layerRules.layers ?? {});
  const roles = new Set([
    ...Object.values(roleDirectories(base.layout)),
    ...Object.values(roleDirectories(head.layout)),
  ]);
  for (const key of new Set([...roles, ...baseKeys, ...headKeys])) {
    const layer = key.split("/").at(-1)!;
    // The defaults a missing key falls back to govern the domain and
    // application layers only; elsewhere a key counts when both sides have it.
    if (
      !roles.has(layer) &&
      !(baseKeys.includes(key) && headKeys.includes(key))
    ) {
      continue;
    }
    const probe = key.includes("/")
      ? `/${key.split("/")[0]}/src/${layer}/probe.ts`
      : `/probe/src/${layer}/probe.ts`;
    const before = new Set(
      getLayerAllowedImports(probe, base.layerRules, base.scope).map(
        tokenIdentity,
      ),
    );
    for (const token of getLayerAllowedImports(
      probe,
      head.layerRules,
      head.scope,
    )) {
      if (before.has(tokenIdentity(token))) continue;
      report(
        "edge-permitted",
        LAYER_RULES,
        `${key} layer`,
        `allowed_imports permits ${token}`,
      );
    }
  }

  if (
    !isSharedKernelAllowed(base.layerRules) &&
    isSharedKernelAllowed(head.layerRules)
  ) {
    report(
      "edge-permitted",
      LAYER_RULES,
      "every layer",
      "may import the shared kernel",
    );
  }

  // 2. Which directory names count as a layer at all.
  const known = new Set(layerNames(head));
  for (const name of layerNames(base)) {
    if (known.has(name)) continue;
    report(
      "rule-off",
      baseKeys.includes(name) ? LAYER_RULES : LAYOUT,
      `${name} layer`,
      "imports into it no longer count as crossing a layer",
    );
  }

  // 3. Which files are held to the domain and application rules.
  const changedEverywhere = new Set<string>();
  const mappedNames = new Set([
    ...Object.keys(asMapping(base.layout.contexts)),
    ...Object.keys(asMapping(head.layout.contexts)),
  ]);
  const defaults = [...roles].map((dir) => `src/${dir}`);
  for (const context of [null, ...mappedNames]) {
    const dirs = new Set(defaults);
    for (const v of [base, head]) {
      const mapped = asMapping(
        asMapping(asMapping(v.layout.contexts)[context ?? ""]).layers,
      );
      Object.values(mapped).forEach((list) =>
        strings(list).forEach((dir) => dirs.add(normalizePath(dir))),
      );
    }
    for (const dir of dirs) {
      const before = heldAs(base, context, `${dir}/probe.ts`);
      const after = heldAs(head, context, `${dir}/probe.ts`);
      if (before === null || before === after) continue;
      // The domain rules are the stricter of the two.
      if (before === "application" && after === "domain") continue;
      if (context === null) changedEverywhere.add(dir);
      else if (changedEverywhere.has(dir)) continue;
      report(
        "rule-off",
        LAYOUT,
        context === null ? `${dir}/` : `${context}: ${dir}/`,
        `the ${before}-layer rules no longer apply`,
      );
    }
  }
}

function compareScope(
  base: RuleView,
  head: RuleView,
  pathExists: (relativePath: string) => boolean,
  report: Report,
) {
  const hidden = strings(base.layout.ignore);
  for (const pattern of strings(head.layout.ignore)) {
    const path = normalizePath(pattern);
    if (path === "" || matchesIgnorePattern(path, hidden)) continue;
    report("path-excluded", LAYOUT, path, "hidden by ignore");
  }

  const roots = [...head.contexts.values()].map((c) => c.root);
  for (const { name, root } of base.contexts.values()) {
    if (roots.some((r) => root === r || root.startsWith(`${r}/`))) continue;
    if (!pathExists(root)) continue;
    report(
      "path-excluded",
      head.contexts.has(name) ? LAYOUT : MANIFEST,
      root,
      head.contexts.has(name)
        ? `context '${name}' now points elsewhere`
        : `context '${name}' is no longer declared`,
    );
  }

  const bare = (scope: string) => scope.replace(/^@+/, "").trim();
  const matched = new Set([
    bare(head.scope),
    bare(base.scope),
    ...strings(head.layout.scopes).map(bare),
  ]);
  for (const scope of strings(base.layout.scopes).map(bare)) {
    if (matched.has(scope)) continue;
    report(
      "rule-off",
      LAYOUT,
      `@${scope}/*`,
      "imports under this scope are not matched to contexts",
    );
  }
}

function finish(found: RuleLoosening[]): RuleLoosening[] {
  const unique = new Map<string, RuleLoosening>();
  for (const entry of found) {
    unique.set(
      JSON.stringify([entry.kind, entry.source, entry.subject, entry.change]),
      entry,
    );
  }
  return [...unique.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, entry]) => entry);
}

/**
 * Everything the head's rules permit that the base's did not. Empty when the
 * rules are equal, reordered or tighter.
 */
export function classifyRulesLoosened({
  base,
  head,
  pathExists = () => true,
}: RuleComparison): RuleLoosening[] {
  const found: RuleLoosening[] = [];
  const report: Report = (kind, source, subject, change) =>
    found.push({ kind, source, subject, change });
  const before = view(base);
  const after = view(head);
  compareCrossContext(before, after, report);
  compareLinterConfig(before, after, report);
  compareLayers(before, after, report);
  compareScope(before, after, pathExists, report);
  return finish(found);
}

/**
 * Baseline entries that are new, or whose expiry moved later or was dropped.
 * `base` must already be remapped through renames (`computePrDiff` returns it).
 */
export function classifyBaselineLoosened(
  base: readonly BaselineEntry[],
  head: readonly BaselineEntry[],
  source: string = BASELINE,
): RuleLoosening[] {
  const accepted = new Map(base.map((e) => [violationKey(e), e]));
  const found: RuleLoosening[] = [];
  for (const entry of head) {
    const subject = `${entry.rule} ${entry.file}${entry.specifier ? ` (${entry.specifier})` : ""}`;
    const before = accepted.get(violationKey(entry));
    if (!before) {
      found.push({
        kind: "baseline-growth",
        source,
        subject,
        change: "entry added",
      });
    } else if (
      before.expires !== undefined &&
      // YYYY-MM-DD, validated on parse, so text order is date order.
      (entry.expires === undefined || entry.expires > before.expires)
    ) {
      found.push({
        kind: "baseline-growth",
        source,
        subject,
        change: `expiry moved from ${before.expires} to ${entry.expires ?? "never"}`,
      });
    }
  }
  return finish(found);
}
