import { listNames, renderDiagnostic } from "./diagnostic-text.js";
import type {
  ApplicationPackageAllowlistEntry,
  DomainPackageAllowlistEntry,
} from "./layer-purity-violation.js";
import type { SourceOutsideLayersAllowlistEntry } from "./source-outside-layers-violation.js";

export type { DomainPackageAllowlistEntry };

export interface MarkerExclusion {
  package: string;
  reason: string;
}

export interface SubpathConvention {
  allowed_consumers: string[];
  enforcement: "error" | "warn";
  require_marker?: boolean;
  marker_exclusions?: MarkerExclusion[];
}

export interface SubpathConventionConfig {
  server?: SubpathConvention;
  client?: SubpathConvention;
}

export interface LinterConfig {
  global_whitelist?: string[];
  /**
   * Per-context exceptions to the domain npm-package ban (ADR-0054 §2c).
   * Declarative on purpose: a project states its exception here rather than the
   * linter hard-coding one. Empty by default in generated projects.
   */
  domain_package_allowlist?: DomainPackageAllowlistEntry[];
  /**
   * Whether `npm-package-in-application` runs. **Opt-in; absent means off**:
   * the application layer may use npm packages by default (ADR-0054 §2c).
   */
  application_packages?: {
    enforce?: boolean;
  };
  /** Per-context exceptions to `npm-package-in-application`. */
  application_package_allowlist?: ApplicationPackageAllowlistEntry[];
  /**
   * Whether `dom-global-in-domain` runs. **Opt-in; absent means off.** It has no
   * allow-list; uses that exist when it is turned on go into the baseline.
   */
  domain_globals?: {
    enforce?: boolean;
  };
  /** Whether `source-outside-layers` runs. **Opt-in; absent means off.** */
  source_outside_layers?: {
    enforce?: boolean;
  };
  /** Files a context keeps directly under `src/`, besides its entry points. */
  source_outside_layers_allowlist?: SourceOutsideLayersAllowlistEntry[];
  package_rules?: {
    name: string;
    restricted_to?: string[];
    cannot_import?: string[];
    /** Config grants beyond the manifest (ADR-0043 ladder step 6). Honored at runtime since the closures era; the type previously omitted it. */
    allowed_imports?: string[];
  }[];
  test_double_rules?: {
    paths?: string[];
    allowed_cross_package_imports?: boolean;
  };
  subpath_conventions?: SubpathConventionConfig;
  /**
   * Opt-in for the `context-declaration-drift` rule (ADR-0057 registry
   * accuracy). ABSENT MEANS OFF, deliberately.
   *
   * The rule asserts that every declared `layers.*` entry names a symbol the
   * context exports. That is true of a CURATED registry, which is what
   * `.architecture/contexts/**` is in this repository. It is false of a
   * GENERATED project's manifest, which is a specification of intent: entries
   * are spelled as file names (`Prisma.adapter.ts`, `rest-controller.in-port.ts`)
   * rather than exported symbols, and with `generator.sync.stubs.enabled: false`
   * the elements they name are deliberately never materialised.
   *
   * Defaulting to on therefore red-walled every scaffolded project and every
   * published consumer whose manifest is a spec — observed on the capstone
   * `Generate -> gate (minimal-addons)` job. A project states that its manifest
   * is a registry by setting this; nothing else turns the rule on.
   */
  context_declarations?: {
    enforce?: boolean;
  };

  /**
   * Whether the import rules' findings on a re-export (`export … from`), a
   * dynamic import or `require` with a literal path, an `import("…")` type or an
   * `import x = require("…")` are violations. **Opt-in; absent means they are
   * reported as warnings.**
   *
   * They are the findings an import declaration of the same module gives, under
   * the same grants. Off by default because a project that is green today has
   * never been checked for them; turn it on, then baseline what is accepted.
   */
  import_forms?: {
    enforce?: boolean;
  };
}

const escapeRegExp = (str: string): string =>
  str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function isSubpathViolation(
  fromPackage: string,
  moduleSpecifier: string,
  scope: string,
  config: LinterConfig,
): {
  violation: true;
  enforcement: "error" | "warn";
  subpathType: "server" | "client";
} | null {
  const conventions = config.subpath_conventions;
  if (!conventions) return null;

  const escapedScope = escapeRegExp(scope);
  const subpathMatch = moduleSpecifier.match(
    new RegExp(`^${escapedScope}/([\\w-]+)/(server|client)$`),
  );
  if (!subpathMatch) return null;

  const [, , subpathType] = subpathMatch;
  const convention = conventions[subpathType as "server" | "client"];
  if (!convention) return null;

  const allowedConsumers = convention.allowed_consumers ?? [];
  if (allowedConsumers.includes(fromPackage)) return null;

  return {
    violation: true,
    enforcement: convention.enforcement,
    subpathType: subpathType as "server" | "client",
  };
}

/**
 * Message detail for `subpath-convention`. Names the consumers the convention
 * lists, and the entry point every other context has to use.
 */
export function describeSubpathViolation(
  fromPackage: string,
  moduleSpecifier: string,
  subpathType: "server" | "client",
  config: LinterConfig,
): string {
  const consumers =
    config.subpath_conventions?.[subpathType]?.allowed_consumers ?? [];
  const mainEntry = moduleSpecifier.slice(0, -`/${subpathType}`.length);
  return renderDiagnostic({
    found: `Package '${fromPackage}' cannot import '${moduleSpecifier}' (${subpathType} subpath)`,
    allowed: `'/${subpathType}' subpaths only in: ${listNames(consumers)}. Other contexts use the main entry point, '${mainEntry}'.`,
    fix: `import what '${mainEntry}' exports, or move this code to a context listed above.`,
  });
}
