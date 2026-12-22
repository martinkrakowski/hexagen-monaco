/* eslint-disable no-console */
import { promises as fs } from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { loadManifest } from "../../../manifest-service.js";
import {
  resolveEmissionDir,
  type LayersConfig,
} from "../../../domain/services/layer-dir-resolver.js";
import type {
  EmissionSite,
  StubKind,
} from "../../../domain/services/emission-plan-builder.js";
import { resolveScope, type Manifest } from "../../../types/manifest.js";
import { git } from "../../shared/brownfield-sidecar.js";
import { findProjectRoot } from "../../shared/project-root.js";
import { writeFileReplace } from "../../shared/sidecar-write.js";
import {
  buildScaffoldPatterns,
  detectHoles,
  templatesWithoutMarker,
  type Hole,
} from "./detect.js";
import {
  CEILING_REL,
  ceilingRaised,
  parseCeiling,
  serializeCeiling,
} from "./ceiling.js";
import {
  couldNotRun,
  judgeHoles,
  renderHoles,
  toHolesJson,
  type HolesOutcome,
} from "./outcome.js";

export interface HolesOptions {
  /** Where to look for the project; defaults to cwd, searched upward. */
  root?: string;
  strict?: boolean;
  /** Git ref whose ceiling this one may not exceed. */
  base?: string;
}

/** The directories stubs are emitted into, and the kind each one holds. */
const SITES: readonly [EmissionSite, StubKind][] = [
  ["domain/entities", "entity"],
  ["domain/value-objects", "valueObject"],
  ["domain/services", "domainService"],
  ["domain/ports/in", "inPort"],
  ["domain/ports/out", "outPort"],
  ["application/use-cases", "useCase"],
  ["application/ports/in", "inPort"],
  ["application/ports/out", "outPort"],
  ["infrastructure/adapters", "adapter"],
];

const SKIP_DIRS = new Set([
  "__tests__",
  "__mocks__",
  "doubles",
  "node_modules",
  "dist",
]);
const SOURCE_FILE = /\.tsx?$/;
const NOT_SOURCE = /\.(?:test|spec|d)\.tsx?$/;

const isMissing = (e: unknown): boolean =>
  e instanceof Error && (e as NodeJS.ErrnoException).code === "ENOENT";

/** Source files under `dir`, tests left out. A missing directory has none. */
async function sourceFiles(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (isMissing(e)) return [];
    throw e;
  }
  const out: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) out.push(...(await sourceFiles(full)));
    } else if (
      entry.isFile() &&
      SOURCE_FILE.test(entry.name) &&
      !NOT_SOURCE.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

async function readCeiling(root: string): Promise<number | null> {
  let text: string;
  try {
    text = await fs.readFile(path.join(root, CEILING_REL), "utf8");
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
  return parseCeiling(text, CEILING_REL);
}

/**
 * The ceiling where this branch left `ref`. The merge base rather than the
 * ref's tip, so a ceiling lowered on the target branch in the meantime does not
 * read as one raised here.
 */
function readBaseCeiling(root: string, ref: string): number | null {
  const commit = ref.startsWith("-")
    ? null
    : git(root, ["merge-base", ref, "HEAD"])?.trim();
  if (!commit) {
    throw new Error(
      `cannot find where HEAD left --base "${ref}"; a shallow clone must fetch the full history first`,
    );
  }
  // `./` makes git read the path relative to root, which may be a subfolder of
  // the repository.
  const listed = git(root, ["ls-tree", "--name-only", commit, CEILING_REL]);
  if (listed === null) throw new Error(`cannot read the tree of ${commit}`);
  if (listed.trim() === "") return null;
  const text = git(root, ["show", `${commit}:./${CEILING_REL}`]);
  if (text === null) throw new Error(`cannot read ${CEILING_REL} at ${commit}`);
  return parseCeiling(text, `${CEILING_REL} at ${commit}`);
}

async function scan(
  root: string,
  manifest: Manifest,
): Promise<{ holes: Hole[]; unmarked: Hole[]; filesScanned: number }> {
  const sync = manifest.generator?.sync;
  const layers: LayersConfig | undefined = sync?.layers;
  const patterns = buildScaffoldPatterns(
    resolveScope(manifest),
    sync?.stubs?.templates,
  );
  const holes: Hole[] = [];
  const unmarked: Hole[] = [];
  const seen = new Set<string>();
  for (const { name } of manifest.bounded_contexts ?? []) {
    // The engine's own guard: such a name has no package directory.
    if (!name || name.includes("/") || name.startsWith(".")) continue;
    if (name.includes("..")) continue;
    for (const [site, kind] of SITES) {
      const dir = path.join(
        root,
        "packages",
        name,
        resolveEmissionDir(layers, site),
      );
      for (const full of (await sourceFiles(dir)).sort()) {
        // Two layers may be configured onto one folder.
        if (seen.has(full)) continue;
        seen.add(full);
        const found = detectHoles(
          {
            file: path.relative(root, full).split(path.sep).join("/"),
            context: name,
            kind,
            text: await fs.readFile(full, "utf8"),
          },
          patterns,
        );
        holes.push(...found.holes);
        unmarked.push(...found.unmarked);
      }
    }
  }
  return { holes, unmarked, filesScanned: seen.size };
}

/** Look for holes and judge them. Never throws: a failure is `could-not-run`. */
export async function runHoles(options: HolesOptions): Promise<HolesOutcome> {
  const strict = options.strict === true;
  const from = path.resolve(options.root ?? process.cwd());
  try {
    const root = findProjectRoot(from);
    if (root === null) {
      return couldNotRun(
        `no .architecture/manifest.yaml found from ${from}`,
        strict,
      );
    }
    const manifest = await loadManifest(root);
    if (!manifest.success) {
      return couldNotRun(`manifest: ${manifest.error.message}`, strict);
    }
    const ceiling = await readCeiling(root);
    const baseCeiling =
      options.base === undefined ? null : readBaseCeiling(root, options.base);
    const found = await scan(root, manifest.value);
    if (found.filesScanned === 0) {
      return couldNotRun(
        "no file in any scaffold directory of the declared contexts, so nothing was checked",
        strict,
      );
    }
    return judgeHoles(
      {
        ...found,
        templatesWithoutMarker: templatesWithoutMarker(
          manifest.value.generator?.sync?.stubs?.templates,
        ),
        ceiling,
        baseCeiling,
      },
      strict,
      ceilingRaised(ceiling, baseCeiling),
    );
  } catch (e) {
    return couldNotRun(e instanceof Error ? e.message : String(e), strict);
  }
}

/** Write today's count as the ceiling, unless that would raise it. */
export async function updateCeiling(
  options: HolesOptions,
): Promise<{ exitCode: 0 | 1 | 2; message: string }> {
  const { report, reason } = await runHoles({ root: options.root });
  const root = findProjectRoot(path.resolve(options.root ?? process.cwd()));
  if (report === null || root === null) {
    return { exitCode: 2, message: `Ceiling not written: ${reason}` };
  }
  const total = report.holes.length;
  const { ceiling } = report;
  if (ceiling !== null && total > ceiling) {
    return {
      exitCode: 1,
      message: `Ceiling not written: ${total} is above the committed ${ceiling}, and it may only go down.`,
    };
  }
  if (total === ceiling) {
    return { exitCode: 0, message: `Ceiling stays at ${ceiling}.` };
  }
  try {
    await writeFileReplace(
      path.join(root, CEILING_REL),
      serializeCeiling(total),
    );
  } catch (e) {
    return {
      exitCode: 2,
      message: `Ceiling not written: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  return {
    exitCode: 0,
    message: `Ceiling ${ceiling === null ? "set to" : `lowered from ${ceiling} to`} ${total} in ${CEILING_REL}.`,
  };
}

export const holesCommander = new Command("holes")
  .description(
    "List generated scaffolds nobody has implemented yet (exit 0 nothing refused, 1 refused by --strict or the ceiling, 2 could not run)",
  )
  .option("--json", "Print one JSON result line on stdout (schemaVersion 1)")
  .option("--strict", "Refuse any unimplemented scaffold")
  .option(
    "--base <ref>",
    `Also refuse a ceiling raised or removed since this git ref (${CEILING_REL})`,
  )
  .option(
    "--update-ceiling",
    `Write the current count to ${CEILING_REL}; never raises it`,
  )
  .option("--root <dir>", "Where to look for the project (defaults to cwd)")
  // Commander exits 1 for its own usage errors, which would read as a refusal.
  .exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : 2))
  .action(
    async (
      opts: HolesOptions & { json?: boolean; updateCeiling?: boolean },
    ) => {
      if (opts.updateCeiling) {
        if (opts.json || opts.strict || opts.base !== undefined) {
          console.error(
            "--update-ceiling cannot be combined with --json, --strict or --base.",
          );
          process.exitCode = 2;
          return;
        }
        const written = await updateCeiling(opts);
        (written.exitCode === 0 ? console.log : console.error)(written.message);
        process.exitCode = written.exitCode;
        return;
      }
      const outcome = await runHoles(opts);
      if (opts.json) {
        process.stdout.write(`${toHolesJson(outcome)}\n`);
      } else if (outcome.exitCode === 2) {
        console.error(renderHoles(outcome));
      } else {
        console.log(renderHoles(outcome));
      }
      process.exitCode = outcome.exitCode;
    },
  );
