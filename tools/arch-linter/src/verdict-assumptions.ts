/**
 * What a lint verdict rests on.
 *
 * "Architecture is compliant" is true of what was looked at, under the
 * exceptions in force. This module names both, so a reader of the verdict does
 * not have to reconstruct them from the config files: accepted baseline entries,
 * allow-list entries, opt-in rules that are off, rule files that are absent,
 * config keys the linter does not read, modules it could not evaluate, paths
 * hidden by `ignore`, whether a base ref was compared, and scope that is left
 * out by a recorded decision.
 *
 * Everything here is pure. The CLI collects the facts while it scans; this
 * module turns them into one structure, one summary line and the detail lines.
 */
import {
  getLayerAllowedImports,
  isSharedKernelAllowed,
  type LayerRules,
} from "./layer-import-violation.js";
import type { BaselineEntry, ViolationRecord } from "./ratchet-baseline.js";
import { violationKey } from "./ratchet-baseline.js";
import { asList, asMapping, strings } from "./untyped-config.js";

export interface AllowListEntry {
  /** Config path of the list the entry sits in, e.g. `domain_package_allowlist`. */
  list: string;
  /** Bounded context the entry applies to, or null when it applies to all. */
  context: string | null;
  value: string;
}

export interface RuleOff {
  rule: string;
  /** The config that turns the rule on. */
  enabledBy: string;
}

/** A rule that runs but cannot report anything under the settings in force. */
export interface RuleInactive {
  rule: string;
  /** Bounded context it is inactive for, or null when that is all of them. */
  context: string | null;
  /** The settings that make it so. */
  because: string;
}

export interface RuleFileMissing {
  file: string;
  effect: string;
}

export interface UnknownConfigKey {
  file: string;
  /** Dotted path of the key, e.g. `subpath_conventions.enforcement`. */
  key: string;
}

export interface ModuleSkip {
  module: string;
  /** The check that did not run for this module. */
  check: string;
  reason: string;
}

export interface ModuleRootMissing {
  module: string;
  /** Repo-relative path that was looked for. */
  root: string;
}

export interface IgnoredPath {
  pattern: string;
  /** Source files of declared modules this pattern hides. */
  filesHidden: number;
}

/**
 * A domain-layer `import(…)` or `require(…)` no rule can judge: its path is
 * computed, or its `require` cannot be traced.
 */
export interface ComputedImport {
  file: string;
  line: number;
}

export interface NeverChecked {
  scope: string;
  /** The record that holds the decision. */
  decision: string;
  /** Names the manifest declares in that scope. */
  declared: string[];
}

export interface VerdictAssumptions {
  /** `partial` under `--staged`: findings outside the staged files are left out. */
  coverage: "full" | "partial";
  /** The counts the `Assumptions:` line prints, without its closing hint. */
  summary: string;
  /**
   * Whether anything was compared with a base ref. When `compared` is false,
   * empty `introduced` / `baselineGrowth` arrays mean "not compared", not "none".
   */
  baseRef: { compared: boolean; ref: string | null };
  baselineAccepted: BaselineEntry[];
  allowListEntries: AllowListEntry[];
  rulesOff: RuleOff[];
  rulesInactive: RuleInactive[];
  ruleFilesMissing: RuleFileMissing[];
  unknownConfigKeys: UnknownConfigKey[];
  modulesSkipped: ModuleSkip[];
  moduleRootsMissing: ModuleRootMissing[];
  ignoredPaths: IgnoredPath[];
  /** Distinct files hidden by any pattern; a file two patterns match counts once. */
  filesHidden: number;
  computedImports: ComputedImport[];
  neverChecked: NeverChecked[];
  /** `--strict-assumptions`: how many entries it counts as failures. */
  strict: { enabled: boolean; failures: number };
}

export interface VerdictFacts {
  coverage: "full" | "partial";
  scope: string;
  linterConfig: unknown;
  layerRules: LayerRules;
  /** Directory name the application-layer rules apply to. */
  applicationLayer: string;
  baseRef: { compared: boolean; ref: string | null };
  /** Findings this run suppressed through the baseline. */
  baselined: readonly ViolationRecord[];
  /** The baseline file's entries, which carry `reason` / `expires`. */
  baselineEntries: readonly BaselineEntry[];
  ruleFilesMissing: readonly RuleFileMissing[];
  modulesSkipped: readonly ModuleSkip[];
  moduleRootsMissing: readonly ModuleRootMissing[];
  ignoredPaths: readonly IgnoredPath[];
  filesHidden: number;
  computedImports: readonly ComputedImport[];
  /** Applications the manifest declares. */
  applications: readonly string[];
  strict: boolean;
}

export const LINTER_CONFIG_FILE = ".architecture/invariants/linter-config.yaml";

/** A nested description of the keys the linter reads; `[]` marks a list of mappings. */
interface KeyShape {
  [key: string]: true | KeyShape | [KeyShape];
}

const SUBPATH_SHAPE: KeyShape = {
  allowed_consumers: true,
  enforcement: true,
  require_marker: true,
  marker_exclusions: [{ package: true, reason: true }],
};

/** Mirrors `LinterConfig` (subpath-violation.ts). */
const LINTER_CONFIG_SHAPE: KeyShape = {
  global_whitelist: true,
  domain_package_allowlist: [{ package: true, allowed_packages: true }],
  application_packages: { enforce: true },
  domain_globals: { enforce: true },
  source_outside_layers: { enforce: true },
  source_outside_layers_allowlist: [{ package: true, allowed_files: true }],
  application_package_allowlist: [{ package: true, allowed_packages: true }],
  package_rules: [
    {
      name: true,
      restricted_to: true,
      cannot_import: true,
      allowed_imports: true,
    },
  ],
  test_double_rules: { paths: true, allowed_cross_package_imports: true },
  subpath_conventions: { server: SUBPATH_SHAPE, client: SUBPATH_SHAPE },
  context_declarations: { enforce: true },
  import_forms: { enforce: true },
};

function walkUnknownKeys(
  value: unknown,
  shape: KeyShape,
  trail: string,
  out: Set<string>,
): void {
  for (const [key, child] of Object.entries(asMapping(value))) {
    const at = trail === "" ? key : `${trail}.${key}`;
    const known = Object.prototype.hasOwnProperty.call(shape, key)
      ? shape[key]
      : undefined;
    if (known === undefined) {
      out.add(at);
    } else if (Array.isArray(known)) {
      // One line per key, not one per list item that carries it.
      for (const item of asList(child)) {
        walkUnknownKeys(item, known[0], `${at}[]`, out);
      }
    } else if (known !== true) {
      walkUnknownKeys(child, known, at, out);
    }
  }
}

/** Keys in `linter-config.yaml` that no rule reads: a typo or a wrong indent. */
export function findUnknownLinterConfigKeys(
  linterConfig: unknown,
): UnknownConfigKey[] {
  const out = new Set<string>();
  walkUnknownKeys(linterConfig, LINTER_CONFIG_SHAPE, "", out);
  return [...out].sort().map((key) => ({ file: LINTER_CONFIG_FILE, key }));
}

/** Every exception `linter-config.yaml` puts in force, one entry per grant. */
export function collectAllowListEntries(
  linterConfig: unknown,
  scope: string,
): AllowListEntry[] {
  const config = asMapping(linterConfig);
  const out: AllowListEntry[] = [];
  const add = (list: string, context: string | null, values: string[]) => {
    for (const value of values) out.push({ list, context, value });
  };

  if (config.global_whitelist === undefined) {
    add("global_whitelist (built-in default)", null, [`${scope}/shared`]);
  } else {
    add("global_whitelist", null, strings(config.global_whitelist));
  }

  // An allow-list of a rule that is off excepts nothing, so it is not listed.
  const perContext = (list: string, values: string, rule?: string) => {
    if (rule && asMapping(config[rule]).enforce !== true) return;
    for (const raw of asList(config[list])) {
      const entry = asMapping(raw);
      if (typeof entry.package !== "string") continue;
      add(list, entry.package, strings(entry[values]));
    }
  };
  perContext("domain_package_allowlist", "allowed_packages");
  perContext(
    "application_package_allowlist",
    "allowed_packages",
    "application_packages",
  );
  perContext(
    "source_outside_layers_allowlist",
    "allowed_files",
    "source_outside_layers",
  );

  // The linter applies the FIRST rule with a given name, so later ones are
  // not in effect and are not listed.
  const seen = new Set<string>();
  for (const raw of asList(config.package_rules)) {
    const rule = asMapping(raw);
    if (typeof rule.name !== "string" || seen.has(rule.name)) continue;
    seen.add(rule.name);
    add(
      "package_rules.allowed_imports",
      rule.name,
      strings(rule.allowed_imports),
    );
    add("package_rules.restricted_to", rule.name, strings(rule.restricted_to));
  }

  const conventions = asMapping(config.subpath_conventions);
  for (const kind of ["server", "client"] as const) {
    const convention = asMapping(conventions[kind]);
    add(
      `subpath_conventions.${kind}.allowed_consumers`,
      null,
      strings(convention.allowed_consumers),
    );
  }
  const server = asMapping(conventions.server);
  if (server.require_marker) {
    add(
      "subpath_conventions.server.marker_exclusions",
      null,
      asList(server.marker_exclusions).flatMap((raw) =>
        strings([asMapping(raw).package]),
      ),
    );
  }

  if (asMapping(config.test_double_rules).allowed_cross_package_imports) {
    add("test_double_rules.allowed_cross_package_imports", null, [
      "__tests__/",
    ]);
  }
  return out;
}

/** Rules that run only when `linter-config.yaml` declares them, and are not declared. */
export function collectRulesOff(linterConfig: unknown): RuleOff[] {
  const config = asMapping(linterConfig);
  const conventions = asMapping(config.subpath_conventions);
  const off: RuleOff[] = [];
  if (asMapping(config.context_declarations).enforce !== true) {
    off.push({
      rule: "context-declaration-drift",
      enabledBy: "context_declarations.enforce: true",
    });
  }
  if (asMapping(config.import_forms).enforce !== true) {
    off.push({
      rule: "import rules on forms other than import declarations",
      enabledBy: "import_forms.enforce: true",
    });
  }
  if (asMapping(config.application_packages).enforce !== true) {
    off.push({
      rule: "npm-package-in-application",
      enabledBy: "application_packages.enforce: true",
    });
  }
  if (asMapping(config.domain_globals).enforce !== true) {
    off.push({
      rule: "dom-global-in-domain",
      enabledBy: "domain_globals.enforce: true",
    });
  }
  if (asMapping(config.source_outside_layers).enforce !== true) {
    off.push({
      rule: "source-outside-layers",
      enabledBy: "source_outside_layers.enforce: true",
    });
  }
  for (const kind of ["server", "client"] as const) {
    if (!conventions[kind]) {
      off.push({
        rule: `subpath-convention (${kind})`,
        enabledBy: `subpath_conventions.${kind}`,
      });
    }
  }
  if (!asMapping(conventions.server).require_marker) {
    off.push({
      rule: "server-marker-unexpected, server-marker-missing",
      enabledBy: "subpath_conventions.server.require_marker: true",
    });
  }
  return off;
}

/**
 * `application-layer-import` accepts every import when the shared kernel is
 * allowed in all layers and the layer lists it: the grant is not tied to the
 * path being imported (see `importPathSatisfiesLayers`).
 */
export function collectRulesInactive(
  layerRules: LayerRules,
  scope: string,
  applicationLayer: string,
): RuleInactive[] {
  if (!isSharedKernelAllowed(layerRules)) return [];
  const shared = `${scope}/shared`;
  // A layer written with no body is null in YAML; it falls back to defaults.
  const layers = Object.fromEntries(
    Object.entries(asMapping(layerRules?.layers)).map(([name, def]) => [
      name,
      asMapping(def),
    ]),
  );
  const rules = (
    layerRules?.layers ? { ...layerRules, layers } : layerRules
  ) as LayerRules;
  const contexts = Object.keys(layers).flatMap((key) => {
    const [context, layer] = key.split("/");
    return context && layer === applicationLayer ? [context] : [];
  });
  return [null, ...contexts].flatMap((context) => {
    const probe = `/${context ?? ""}/src/${applicationLayer}/probe.ts`;
    const allowed = strings(getLayerAllowedImports(probe, rules, scope));
    if (!allowed.includes(shared)) return [];
    return [
      {
        rule: "application-layer-import",
        context,
        because: `shared_kernel.allowed_in_all_layers is on and allowed_imports lists ${shared}`,
      },
    ];
  });
}

/** Baseline entries that suppressed a finding in this run, once each. */
function acceptedEntries(facts: VerdictFacts): BaselineEntry[] {
  const used = new Set(facts.baselined.map(violationKey));
  const out = new Map<string, BaselineEntry>();
  for (const entry of facts.baselineEntries) {
    const key = violationKey(entry);
    if (used.has(key) && !out.has(key)) out.set(key, entry);
  }
  return [...out.values()];
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function buildVerdictAssumptions(
  facts: VerdictFacts,
): VerdictAssumptions {
  const parts = {
    baselineAccepted: acceptedEntries(facts),
    allowListEntries: collectAllowListEntries(facts.linterConfig, facts.scope),
    rulesOff: collectRulesOff(facts.linterConfig),
    rulesInactive: collectRulesInactive(
      facts.layerRules,
      facts.scope,
      facts.applicationLayer,
    ),
    ruleFilesMissing: [...facts.ruleFilesMissing],
    unknownConfigKeys: findUnknownLinterConfigKeys(facts.linterConfig),
    modulesSkipped: [...facts.modulesSkipped],
    moduleRootsMissing: [...facts.moduleRootsMissing],
    ignoredPaths: [...facts.ignoredPaths],
    filesHidden: facts.filesHidden,
    computedImports: [...facts.computedImports],
    neverChecked: [
      {
        scope: "applications",
        decision: "arch-linter finding 0001",
        declared: [...facts.applications],
      },
    ],
  };
  // Every count, every run, zeros included: an absent "0" reads like a check
  // that was not made.
  const summary = [
    count(
      parts.baselineAccepted.length,
      "baseline entry accepted",
      "baseline entries accepted",
    ),
    count(
      parts.allowListEntries.length,
      "allow-list entry",
      "allow-list entries",
    ),
    count(parts.rulesOff.length, "opt-in rule off", "opt-in rules off"),
    count(
      parts.rulesInactive.length,
      "rule inactive by setting",
      "rules inactive by setting",
    ),
    count(
      parts.ruleFilesMissing.length,
      "rule file missing",
      "rule files missing",
    ),
    count(
      parts.unknownConfigKeys.length,
      "unknown config key",
      "unknown config keys",
    ),
    count(
      parts.moduleRootsMissing.length,
      "module root not found",
      "module roots not found",
    ),
    count(
      parts.modulesSkipped.length,
      "module check skipped",
      "module checks skipped",
    ),
    `${count(parts.filesHidden, "file", "files")} hidden by ${count(parts.ignoredPaths.length, "ignore pattern", "ignore patterns")}`,
    count(parts.computedImports.length, "computed import", "computed imports") +
      " in the domain not checked",
    facts.baseRef.compared
      ? `compared with ${facts.baseRef.ref ?? "a base ref"}`
      : "base ref not compared",
    "applications not checked",
  ].join(", ");

  // Only what a project can fix by editing its own files. An accepted baseline
  // entry or an opt-in rule left off is a choice, not a fault.
  const failures =
    parts.moduleRootsMissing.length +
    parts.modulesSkipped.length +
    parts.computedImports.length +
    parts.ruleFilesMissing.length +
    parts.unknownConfigKeys.length;

  return {
    coverage: facts.coverage,
    summary,
    baseRef: { ...facts.baseRef },
    ...parts,
    strict: { enabled: facts.strict, failures: facts.strict ? failures : 0 },
  };
}

/** The entries `--strict-assumptions` fails on, one line each. */
export function formatStrictFailures(a: VerdictAssumptions): string[] {
  return [
    ...a.moduleRootsMissing.map(
      (m) => `module '${m.module}': root directory not found at ${m.root}`,
    ),
    ...a.modulesSkipped.map(
      (m) => `module '${m.module}': ${m.check} did not run (${m.reason})`,
    ),
    ...a.computedImports.map(
      (c) =>
        `${c.file}:${c.line}: import path is computed or its require cannot be traced, cannot check`,
    ),
    ...a.ruleFilesMissing.map((f) => `${f.file} not found: ${f.effect}`),
    ...a.unknownConfigKeys.map((k) => `${k.file}: unknown key '${k.key}'`),
  ];
}

/** The `--assumptions` block: every entry behind the counts, one per line. */
export function formatAssumptionDetails(a: VerdictAssumptions): string[] {
  const lines: string[] = [];
  const section = (title: string, items: string[]) => {
    if (items.length === 0) return;
    lines.push(`${title}:`, ...items.map((item) => ` - ${item}`));
  };
  section(
    "Baseline entries accepted",
    a.baselineAccepted.map(
      (e) =>
        `${e.rule} ${e.file}${e.specifier ? ` (${e.specifier})` : ""}${e.expires ? ` until ${e.expires}` : ""}${e.reason ? `: ${e.reason}` : ""}`,
    ),
  );
  section(
    "Allow-list entries",
    a.allowListEntries.map(
      (e) => `${e.list}${e.context ? ` [${e.context}]` : ""}: ${e.value}`,
    ),
  );
  section(
    "Opt-in rules off",
    a.rulesOff.map((r) => `${r.rule} (turned on by ${r.enabledBy})`),
  );
  section(
    "Rules inactive by setting",
    a.rulesInactive.map(
      (r) => `${r.rule}${r.context ? ` [${r.context}]` : ""}: ${r.because}`,
    ),
  );
  section(
    "Rule files missing",
    a.ruleFilesMissing.map((f) => `${f.file}: ${f.effect}`),
  );
  section(
    "Config keys no rule reads",
    a.unknownConfigKeys.map((k) => `${k.file}: ${k.key}`),
  );
  section(
    "Module roots not found",
    a.moduleRootsMissing.map((m) => `${m.module}: ${m.root}`),
  );
  section(
    "Computed imports in the domain, not checked",
    a.computedImports.map((c) => `${c.file}:${c.line}`),
  );
  section(
    "Module checks skipped",
    a.modulesSkipped.map((m) => `${m.module}: ${m.check} (${m.reason})`),
  );
  section(
    "Paths hidden by layout.yaml ignore",
    a.ignoredPaths.map(
      (p) => `${p.pattern}: ${count(p.filesHidden, "file", "files")}`,
    ),
  );
  section(
    "Never checked, by decision",
    a.neverChecked.map(
      (n) =>
        `${n.scope}${n.declared.length > 0 ? ` (${n.declared.join(", ")})` : ""}: ${n.decision}`,
    ),
  );
  return lines;
}
