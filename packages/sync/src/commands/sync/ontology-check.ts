import { promises as fs } from "node:fs";
import type { Manifest } from "../../types/manifest.js";
import { matchesScope } from "../../scope-filter.js";
import {
  parseOntologyYaml,
  resolveOntologyWorkspace,
} from "../ontology/config.js";

/** One generated ontology file that is not what the ontology source generates. */
export interface OntologyDriftFile {
  /** Workspace-relative path. */
  path: string;
  kind: "missing" | "modified";
}

/** The `ontology` key of the `sync --check --json` line. */
export interface OntologyCheck {
  status: "converged" | "drift" | "could-not-run";
  files: OntologyDriftFile[];
  /** Why the check could not run; `null` otherwise. */
  reason: string | null;
}

/**
 * Compare the generated ontology files on disk with what the manifest's
 * ontology source generates now. `null` when the manifest has no `ontology`
 * key. Writes nothing and never throws: whatever stops the comparison is
 * `could-not-run`, never `converged`.
 *
 * `only` is the run's `--only` list; a difference outside it is left out, as
 * for every other generated file.
 */
export async function checkOntologyOutput(
  root: string,
  manifest: Manifest,
  only: readonly string[] = [],
): Promise<OntologyCheck | null> {
  if (manifest.ontology === undefined) return null;
  const couldNotRun = (reason: string): OntologyCheck => ({
    status: "could-not-run",
    files: [],
    reason,
  });
  try {
    const resolved = await resolveOntologyWorkspace(root, manifest);
    if (!resolved.success) return couldNotRun(resolved.error.message);
    const workspace = resolved.value;
    if (workspace === null) return null;

    const compiler = await import("../ontology/compiler.js");
    const source = {
      ontologyPath: workspace.sourcePath,
      knownBoundedContexts: workspace.knownBoundedContexts,
      parse: parseOntologyYaml,
    };
    let entries: readonly OntologyDriftFile[];
    if (await isAbsent(workspace.outDirPath)) {
      // Nothing was generated yet: every file is missing. The disk check
      // refuses an absent folder, which would hide what to do about it.
      const emitted = await compiler.emitOntologyFromDisk(source);
      if (!emitted.success) return couldNotRun(describe(emitted.error));
      entries = emitted.value.map((file) => ({
        path: file.path,
        kind: "missing",
      }));
    } else {
      const report = await compiler.checkOntologyDiskDrift({
        ...source,
        outDir: workspace.outDirPath,
      });
      if (!report.success) return couldNotRun(describe(report.error));
      entries = report.value.entries;
    }
    const files = entries
      .map(({ path, kind }) => ({ path: `${workspace.outDir}/${path}`, kind }))
      .filter((file) => only.length === 0 || matchesScope(file.path, only));
    return {
      status: files.length > 0 ? "drift" : "converged",
      files,
      reason: null,
    };
  } catch (e) {
    return couldNotRun(e instanceof Error ? e.message : String(e));
  }
}

function describe(error: { code: string; message: string }): string {
  return `[${error.code}] ${error.message}`;
}

async function isAbsent(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return false;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw e;
  }
}

/** The stderr text for a check that failed, or `null` when it converged. */
export function describeOntologyCheck(check: OntologyCheck): string | null {
  if (check.status === "could-not-run") {
    return `Ontology check could not run: ${check.reason}`;
  }
  if (check.status === "converged") return null;
  const list = check.files.map((f) => `${f.path} (${f.kind})`).join(", ");
  return `Ontology drift: ${check.files.length} generated file(s) differ from the ontology source: ${list}. Run \`hexagen ontology generate\` to converge.`;
}
