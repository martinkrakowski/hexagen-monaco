/**
 * `source-outside-layers`: a source file directly under a context's `src/`.
 *
 * The layer rules hold a file to the layer its directory names. A file that
 * sits beside the layer directories is in none, so those rules say nothing
 * about it. This rule names such files. The entry points of a package belong
 * there; anything else needs an entry in `source_outside_layers_allowlist`.
 *
 * Opt-in: `source_outside_layers.enforce: true` in `linter-config.yaml`.
 *
 * Pure module: no filesystem access, no `process.*`.
 */
import { renderDiagnostic } from "./diagnostic-text.js";
import { grantsFor } from "./untyped-config.js";

/** Stable rule id. Part of the baseline key — renaming invalidates entries. */
export const SOURCE_OUTSIDE_LAYERS_RULE = "source-outside-layers" as const;

/** The entry points of a package, which join the layers and sit in none. */
export const ENTRY_POINT_FILES: readonly string[] = [
  "index.ts",
  "server.ts",
  "client.ts",
  "cli.ts",
];

const SOURCE_FILE = /\.(ts|tsx|mts|cts)$/;
/** A declaration file holds no code; a test file is part of no layer. */
const EXEMPT_FILE = /\.(d\.(ts|mts|cts)|(test|spec)\.(ts|tsx|mts|cts))$/;

export interface SourceOutsideLayersAllowlistEntry {
  /** Bounded context, or `*` for all. */
  package: string;
  /** File names directly under `src/`. */
  allowed_files?: string[];
}

export interface SourceOutsideLayersInput {
  filePath: string;
  /** The context's root directory. */
  contextRoot: string;
  contextName: string;
  allowlist?: SourceOutsideLayersAllowlistEntry[];
  /** The context's `layers` in `layout.yaml`, when it has them. */
  layerDirs?: Readonly<Record<string, readonly string[]>>;
}

export interface SourceOutsideLayersViolation {
  rule: typeof SOURCE_OUTSIDE_LAYERS_RULE;
  detail: string;
}

const toPosix = (filePath: string) => filePath.replace(/\\/g, "/");

/** Whether `layout.yaml` puts this path, relative to the context, in a layer. */
export function isMappedByLayout(
  pathInContext: string,
  layerDirs: Readonly<Record<string, readonly string[]>> | undefined,
): boolean {
  return Object.values(layerDirs ?? {})
    .flat()
    .some((dir) => {
      const mapped = toPosix(dir).replace(/^\/+|\/+$/g, "");
      return pathInContext === mapped || pathInContext.startsWith(`${mapped}/`);
    });
}

export function checkSourceOutsideLayers({
  filePath,
  contextRoot,
  contextName,
  allowlist,
  layerDirs,
}: SourceOutsideLayersInput): SourceOutsideLayersViolation | null {
  const file = toPosix(filePath);
  const sources = `${toPosix(contextRoot).replace(/\/+$/, "")}/src/`;
  if (!file.startsWith(sources)) return null;
  const fileName = file.slice(sources.length);
  if (fileName.includes("/") || !SOURCE_FILE.test(fileName)) return null;
  if (EXEMPT_FILE.test(fileName)) return null;
  if (ENTRY_POINT_FILES.includes(fileName)) return null;
  if (isMappedByLayout(`src/${fileName}`, layerDirs)) return null;
  if (grantsFor(allowlist, contextName, "allowed_files").includes(fileName)) {
    return null;
  }

  return {
    rule: SOURCE_OUTSIDE_LAYERS_RULE,
    detail: renderDiagnostic({
      found: `Source file '${fileName}' sits directly under src/, in no layer.`,
      allowed: `directly under src/: ${ENTRY_POINT_FILES.join(", ")}.`,
      fix: "move the file into the directory of the layer it belongs to.",
    }),
  };
}
