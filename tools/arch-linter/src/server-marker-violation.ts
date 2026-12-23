import * as path from "node:path";
import * as fs from "node:fs";
import { renderDiagnostic } from "./diagnostic-text.js";
import { isInside } from "./module-file-scope.js";
import type { LinterConfig, MarkerExclusion } from "./subpath-violation.js";

export interface UnexpectedMarkerViolation {
  type: "unexpected-server-marker";
  enforcement: "error" | "warn";
  filePath: string;
  message: string;
}

export interface MissingMarkerViolation {
  type: "missing-server-marker";
  enforcement: "error" | "warn";
  filePath: string;
  message: string;
}

export interface BrokenServerExportViolation {
  type: "broken-server-export";
  enforcement: "error";
  filePath: string;
  message: string;
}

export type ServerMarkerViolation =
  | UnexpectedMarkerViolation
  | MissingMarkerViolation
  | BrokenServerExportViolation;

const SERVER_ONLY_MARKER_LINE = "// @hexagen-server-only";
const SERVER_BARREL = "src/server.ts";

export function hasServerOnlyMarker(fileText: string): boolean {
  for (const line of fileText.split("\n")) {
    const trimmed = line.trim();

    if (
      trimmed &&
      !trimmed.startsWith("//") &&
      !trimmed.startsWith("*") &&
      !trimmed.startsWith("/*")
    ) {
      break;
    }

    if (/@hexagen-server-only\b/.test(line)) {
      return true;
    }
  }
  return false;
}

export function checkUnexpectedMarker(
  filePath: string,
  fileText: string,
  config: LinterConfig,
): UnexpectedMarkerViolation | null {
  if (!config.subpath_conventions?.server?.require_marker) return null;
  if (!hasServerOnlyMarker(fileText)) return null;
  if (
    filePath.endsWith("/src/server.ts") ||
    filePath.endsWith("\\src\\server.ts")
  )
    return null;

  return {
    type: "unexpected-server-marker",
    enforcement: config.subpath_conventions.server.enforcement,
    filePath,
    message: renderDiagnostic({
      found: `@hexagen-server-only marker found in non-server barrel (${filePath}).`,
      allowed: "the marker in a package's src/server.ts only.",
      fix: "delete the marker line here. If this code must stay server-only, export it from src/server.ts and not from the main entry point.",
    }),
  };
}

function distToSource(distPath: string): string {
  return distPath
    .replace("./dist/", "./src/")
    .replace(".d.ts", ".ts")
    .replace(".js", ".ts")
    .replace(".cjs", ".ts")
    .replace(".mjs", ".ts");
}

/** An export can only name a file of its own package. */
function existingInPackage(
  packageDir: string,
  sourcePath: string,
  fileExists: (p: string) => boolean,
): string | null {
  const absolutePath = path.join(packageDir, sourcePath);
  return isInside(packageDir, absolutePath) && fileExists(absolutePath)
    ? absolutePath
    : null;
}

export function resolveServerBarrelPath(
  packageDir: string,
  serverExport: unknown,
  fileExists: (p: string) => boolean = fs.existsSync,
): string | null {
  if (typeof serverExport === "string") {
    const sourcePath = distToSource(serverExport);
    return existingInPackage(packageDir, sourcePath, fileExists);
  }

  if (typeof serverExport === "object" && serverExport !== null) {
    const cond = serverExport as Record<string, unknown>;
    const typesPath = cond.types || cond.import;

    if (typeof typesPath === "string") {
      const sourcePath = distToSource(typesPath);
      return existingInPackage(packageDir, sourcePath, fileExists);
    }
  }

  return null;
}

/**
 * With `src/server.ts` on disk there is one right mapping, so it can be pasted.
 * Without it the export may be a leftover or the file may still be unwritten,
 * and only the author knows which.
 */
function describeBrokenServerExport(
  packageDir: string,
  fileExists: (p: string) => boolean,
): string {
  const found = `Package declares ./server export but source file cannot be resolved. Check exports field mapping.`;
  const allowed = `a ./server export whose dist path mirrors ${SERVER_BARREL}.`;
  if (!fileExists(path.join(packageDir, ...SERVER_BARREL.split("/")))) {
    return renderDiagnostic({
      found,
      allowed,
      fix: `create ${SERVER_BARREL}, or remove the ./server export if the package has no server code.`,
    });
  }
  return renderDiagnostic({
    found,
    allowed,
    fix: `point the export at ${SERVER_BARREL}.`,
    paste: {
      into: `"exports" in package.json`,
      text: `"./server": { "types": "./dist/server.d.ts", "default": "./dist/server.js" }`,
    },
  });
}

export function checkMissingMarker(
  packageDir: string,
  packageName: string,
  packageExports: Record<string, unknown>,
  config: LinterConfig,
  readFile: (filePath: string) => string,
  fileExists: (p: string) => boolean = fs.existsSync,
): MissingMarkerViolation | BrokenServerExportViolation | null {
  if (!config.subpath_conventions?.server?.require_marker) return null;

  if (!Object.prototype.hasOwnProperty.call(packageExports, "./server")) {
    return null;
  }
  const serverExport = packageExports["./server"];

  const exclusions: MarkerExclusion[] =
    config.subpath_conventions.server.marker_exclusions ?? [];
  if (exclusions.some((ex: MarkerExclusion) => ex.package === packageName)) {
    return null;
  }

  const serverBarrelPath = resolveServerBarrelPath(
    packageDir,
    serverExport,
    fileExists,
  );
  if (!serverBarrelPath) {
    return {
      type: "broken-server-export",
      enforcement: "error",
      filePath: path.join(packageDir, "package.json"),
      message: describeBrokenServerExport(packageDir, fileExists),
    };
  }

  const fileText = readFile(serverBarrelPath);
  if (hasServerOnlyMarker(fileText)) return null;

  return {
    type: "missing-server-marker",
    enforcement: config.subpath_conventions.server.enforcement,
    filePath: serverBarrelPath,
    message: renderDiagnostic({
      found: `Server barrel missing @hexagen-server-only marker at start of file, before any imports.`,
      allowed: "a server barrel whose first lines carry the marker comment.",
      fix: "add the marker as the first line of the file.",
      paste: { into: "line 1", text: SERVER_ONLY_MARKER_LINE },
    }),
  };
}
