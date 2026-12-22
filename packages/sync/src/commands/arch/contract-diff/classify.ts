/**
 * Does a change touch a contract, or only an implementation?
 *
 * Pure: it gets both sides of every changed file and never reads git or disk.
 * The answer is one-sided on purpose. A file counts as "implementation" only
 * when this module can show that nothing outside it can tell; everything it
 * cannot judge is reported as a contract change, with the reason.
 */
import { ts } from "ts-morph";
import type { Manifest } from "../../../types/manifest.js";

export type ContractArea =
  | "in-port"
  | "out-port"
  | "manifest"
  | "public-exports"
  | "architecture-rules"
  | "baseline"
  /** Not a kind of change that can be judged, so it counts. */
  | "unknown";

export interface ContractChange {
  area: ContractArea;
  /** Workspace-relative path the change was found in. */
  file: string;
  detail: string;
}

export interface ChangedFile {
  /** Workspace-relative, `/`-separated. */
  path: string;
  /** null when the file does not exist on that side. */
  before: string | null;
  after: string | null;
}

/** The nearest package.json above a file, as text on both sides. */
export interface OwningPackage {
  /** Workspace-relative directory; "" for the workspace root. */
  dir: string;
  before: string | null;
  after: string | null;
}

export interface ChangeSet {
  files: readonly ChangedFile[];
  /** The package a path belongs to; null when no package.json is above it. */
  ownerOf(path: string): OwningPackage | null;
  /** Port directories (workspace-relative) of both manifests. */
  portDirs: readonly { dir: string; direction: "in" | "out" }[];
}

const TEST_FILE = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const DOC_FILE = /\.(md|mdx|txt)$|(^|\/)LICENSE$/;
const TEST_CONFIG = /(^|\/)(vitest|jest|playwright|prettier)\.[\w.-]+$/;
const DECLARATION_FILE = /\.d(\.[\w-]+)?\.[cm]?ts$/;
const TS_FILE = /\.[cm]?tsx?$/;
const LINT_CONFIG = /(^|\/)(eslint\.config\.[cm]?[jt]s|\.eslintrc[\w.]*)$/;
const LOCK_FILE = /(^|\/)(yarn\.lock|package-lock\.json|pnpm-lock\.yaml)$/;
const TS_CONFIG = /(^|\/)tsconfig[\w.-]*\.json$/;

/**
 * package.json fields no consumer of the package can observe. Every other field
 * counts, one this list has never heard of included. `version` is here because
 * a release alone changes nothing else a consumer sees.
 */
const PRIVATE_FIELDS: ReadonlySet<string> = new Set([
  "version",
  "description",
  "keywords",
  "author",
  "contributors",
  "homepage",
  "repository",
  "bugs",
  "funding",
  "packageManager",
]);
/** These scripts run on the consumer's machine; the others do not. */
const INSTALL_SCRIPT = /^(pre|post)?(install|prepare)$/;

type Json = Record<string, unknown>;

/** null for "no such file"; undefined for "cannot be read as an object". */
function parseObject(text: string | null): Json | null | undefined {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Json)
      : undefined;
  } catch {
    return undefined;
  }
}

/** What a consumer can observe of a package.json. */
function publicFields(pkg: Json): Json {
  const { scripts, ...rest } = pkg;
  const isPlain = typeof scripts === "object" && scripts !== null;
  return Object.fromEntries([
    ...Object.entries(rest).filter(([field]) => !PRIVATE_FIELDS.has(field)),
    ...(isPlain
      ? Object.entries(scripts)
          .filter(([name]) => INSTALL_SCRIPT.test(name))
          .map(([name, script]) => [`scripts.${name}`, script])
      : [["scripts", scripts]]),
  ]) as Json;
}

/** Every string in a value: paths of an `exports` map, whatever its nesting. */
const stringsIn = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : typeof value === "object" && value !== null
      ? Object.values(value).flatMap(stringsIn)
      : [];

/** `src/api.d.ts`, `./dist/api.js` and `api` are all `api`. */
const stem = (path: string): string =>
  (path.split("/").pop() ?? "").split(".")[0] ?? "";

/**
 * Why a new file may be reachable from outside the package without a change in
 * any other file, judged by one side of its package.json; null when it is not.
 * package.json names built files and this is a source, so only the names are
 * compared, in every public field: too many matches, never too few.
 */
function entryPoint(path: string, pkg: Json): string | null {
  // These two are no paths, and a source named like the package is common.
  const fields: Json = {
    ...publicFields(pkg),
    name: undefined,
    type: undefined,
  };
  const isOpen = [
    fields.exports,
    fields.typesVersions,
    fields.publishConfig,
  ].some((v) => stringsIn(v).some((s) => s.includes("*") || s.endsWith("/")));
  if (isOpen) return "added, and package.json exports a whole folder";
  return stringsIn(fields).some((s) => stem(s) === stem(path))
    ? "added, and package.json names an entry point like it"
    : null;
}

/**
 * What a TypeScript file shows to its importers: its declaration file, without
 * comments. `exact: false` when a type has to be inferred from an
 * implementation; then the text says less than importers see.
 */
export function declaredSurface(
  path: string,
  text: string,
): { text: string; exact: boolean } {
  if (DECLARATION_FILE.test(path)) {
    // Already a declaration file, which TypeScript refuses to derive again.
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.ESNext);
    const printer = ts.createPrinter({ removeComments: true });
    // The printer keeps `/// <reference …>` lines, which are part of it.
    return { text: printer.printFile(file).trim(), exact: true };
  }
  const out = ts.transpileDeclaration(text, {
    fileName: path,
    reportDiagnostics: true,
    compilerOptions: {
      isolatedDeclarations: true,
      declaration: true,
      removeComments: true,
      stripInternal: false,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.Preserve,
    },
  });
  return {
    text: out.outputText.trim(),
    exact: (out.diagnostics ?? []).length === 0,
  };
}

/** What an importer may notice between two versions of a file, or null. */
function surfaceChange(
  path: string,
  before: string,
  after: string,
): string | null {
  const [a, b] = [declaredSurface(path, before), declaredSurface(path, after)];
  if (a.text !== b.text) return "exported declarations changed";
  return a.exact && b.exact
    ? null
    : "an exported type is inferred from code that changed; annotate it to get a precise answer";
}

/** In a file without imports and exports, every declaration is global. */
const declaresGlobals = (path: string, text: string): boolean =>
  /\bdeclare\s+(global|module)\b/.test(text) ||
  !ts.isExternalModule(ts.createSourceFile(path, text, ts.ScriptTarget.ESNext));

const NO_EXPORTS = /^(export \{\};?)?$/;

function sourceChange(
  file: ChangedFile,
  owner: OwningPackage,
): ContractChange | null {
  const change = (area: ContractArea, detail: string): ContractChange => ({
    area,
    file: file.path,
    detail,
  });
  const exportsNothing = (text: string): boolean => {
    const surface = declaredSurface(file.path, text);
    return surface.exact && NO_EXPORTS.test(surface.text);
  };

  if (file.before === null) {
    if (file.after === null || exportsNothing(file.after)) return null;
    // A new file reaches consumers through an export in another file, and that
    // file's own change is what gets reported. Three things need no other file:
    // an entry point, a folder that is exported whole, and global declarations.
    const sides = [owner.before, owner.after].map(parseObject);
    if (sides.includes(undefined)) {
      return change("public-exports", "added, and package.json cannot be read");
    }
    const entry = sides
      .map((pkg) => (pkg ? entryPoint(file.path, pkg) : null))
      .find((reason) => reason !== null);
    if (entry) return change("public-exports", entry);
    if (stem(file.path) === "index") {
      return change("public-exports", "added an entry point or barrel");
    }
    if (
      DECLARATION_FILE.test(file.path) ||
      declaresGlobals(file.path, file.after)
    ) {
      return change("public-exports", "added a file that can declare globals");
    }
    return null;
  }
  if (file.after === null) {
    return exportsNothing(file.before)
      ? null
      : change("public-exports", "removed a file that exports something");
  }
  const detail = surfaceChange(file.path, file.before, file.after);
  return detail === null ? null : change("public-exports", detail);
}

function packageJsonChange(file: ChangedFile): ContractChange | null {
  const before = parseObject(file.before);
  const after = parseObject(file.after);
  const change = (detail: string): ContractChange => ({
    area: "public-exports",
    file: file.path,
    detail,
  });
  if (before === undefined || after === undefined) {
    return { ...change("package.json cannot be read"), area: "unknown" };
  }
  if (before === null || after === null) {
    return change(before === null ? "package added" : "package removed");
  }
  const [old, now] = [publicFields(before), publicFields(after)];
  const changed = [
    ...new Set([...Object.keys(old), ...Object.keys(now)]),
  ].filter((f) => JSON.stringify(old[f]) !== JSON.stringify(now[f]));
  return changed.length > 0 ? change(`changed: ${changed.join(", ")}`) : null;
}

function architectureChange(path: string): ContractChange | null {
  const inside = path.slice(".architecture/".length);
  const change = (area: ContractArea, detail: string): ContractChange => ({
    area,
    file: path,
    detail,
  });
  if (DOC_FILE.test(path)) return null;
  if (/^[\w-]*(baseline|ceiling)[\w-]*\.json$/.test(inside)) {
    return change("baseline", "accepted findings changed");
  }
  if (inside.startsWith("invariants/") || inside === "layout.yaml") {
    return change("architecture-rules", "rules or allow-list changed");
  }
  return change("manifest", "changed");
}

function fileChange(file: ChangedFile, set: ChangeSet): ContractChange | null {
  const { path } = file;
  // Same text, so only the mode changed. U+FFFD stands for bytes that are not
  // text; two different binaries can decode alike.
  if (file.before === file.after && !file.before?.includes("\uFFFD")) {
    return null;
  }
  if (path.startsWith(".architecture/")) return architectureChange(path);
  if (TEST_FILE.test(path) || DOC_FILE.test(path)) return null;

  const port = set.portDirs.find((p) => path.startsWith(`${p.dir}/`));
  if (port !== undefined) {
    // Comments and formatting are not part of the contract.
    if (
      file.before !== null &&
      file.after !== null &&
      TS_FILE.test(path) &&
      surfaceChange(path, file.before, file.after) === null
    ) {
      return null;
    }
    return {
      area: port.direction === "in" ? "in-port" : "out-port",
      file: path,
      detail:
        file.before === null
          ? "added"
          : file.after === null
            ? "removed"
            : "changed",
    };
  }
  const unknown = (detail: string): ContractChange => ({
    area: "unknown",
    file: path,
    detail,
  });
  if (LINT_CONFIG.test(path)) {
    return {
      area: "architecture-rules",
      file: path,
      detail: "lint configuration changed",
    };
  }
  if (LOCK_FILE.test(path)) {
    return unknown("a dependency version can change a re-exported type");
  }
  if (TS_CONFIG.test(path)) {
    return unknown("compiler settings can change what a package exports");
  }
  if (/(^|\/)package\.json$/.test(path)) return packageJsonChange(file);
  if (TEST_CONFIG.test(path)) return null;
  // Nothing imports an application, so it has no exports to change.
  if (path.startsWith("apps/")) return null;

  const owner = set.ownerOf(path);
  if (owner === null || owner.dir === "") {
    // Outside every workspace package: a contract only if the root itself is a
    // package that publishes something.
    const sides = [owner?.before ?? null, owner?.after ?? null].map(
      parseObject,
    );
    if (sides.includes(undefined)) return unknown("no readable package.json");
    if (
      sides.some((pkg) =>
        JSON.stringify(publicFields(pkg ?? {})).includes(path),
      )
    ) {
      return unknown("published by the root package");
    }
    const isLibrary = sides.some((pkg) =>
      ["exports", "main", "module", "browser", "types", "typings"].some(
        (field) => pkg?.[field] !== undefined,
      ),
    );
    if (owner === null || !isLibrary || path.startsWith(".")) return null;
  }
  return TS_FILE.test(path)
    ? sourceChange(file, owner)
    : unknown("not a kind of package file that can be judged");
}

/** The contract changes visible in the files alone. */
export function fileChanges(set: ChangeSet): ContractChange[] {
  return set.files
    .map((file) => fileChange(file, set))
    .filter((c): c is ContractChange => c !== null);
}

type Context = NonNullable<Manifest["bounded_contexts"]>[number];

function portEntries(manifest: Manifest): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const context of manifest.bounded_contexts ?? []) {
    for (const layer of ["domain", "application"] as const) {
      const ports = context.layers?.[layer]?.ports;
      for (const direction of ["in", "out"] as const) {
        for (const port of ports?.[direction] ?? []) {
          const name = typeof port === "string" ? port : port.name;
          out.set(`${direction}-port ${context.name}/${name}`, port);
        }
      }
    }
  }
  return out;
}

function diffKeys(
  before: Map<string, unknown>,
  after: Map<string, unknown>,
): string[] {
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter(
      (k) => JSON.stringify(before.get(k)) !== JSON.stringify(after.get(k)),
    )
    .map((k) =>
      !before.has(k)
        ? `${k} added`
        : !after.has(k)
          ? `${k} removed`
          : `${k} changed`,
    );
}

/**
 * Names what changed between two manifests, already merged when they are split.
 * It only explains: that a manifest file changed is reported by `fileChanges`
 * in any case, so a difference missed here is not lost.
 */
export function manifestChanges(
  before: Manifest,
  after: Manifest,
): ContractChange[] {
  const contexts = (m: Manifest): Map<string, unknown> =>
    new Map(
      (m.bounded_contexts ?? []).map((c: Context) => [
        `context ${c.name}`,
        { ...c, layers: undefined },
      ]),
    );
  const file = ".architecture/manifest.yaml";
  return [
    ...diffKeys(contexts(before), contexts(after)).map((detail) => ({
      area: "manifest" as const,
      file,
      detail,
    })),
    ...diffKeys(portEntries(before), portEntries(after)).map((detail) => ({
      area: detail.startsWith("in-port")
        ? ("in-port" as const)
        : ("out-port" as const),
      file,
      detail: `${detail} in the manifest`,
    })),
  ];
}
