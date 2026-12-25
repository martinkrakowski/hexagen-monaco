import path from "node:path";
import { SyncFlags, SyncConfig } from "./config.js";
import { MigrationReport } from "./migration-report.js";
import { SyncJournal } from "./journal.js";
import { LockFile } from "./lock.js";

import { runArchLinter } from "./linter.js";
import { ensureLayerFolders } from "./generators/layer-folders.js";
import { generateBarrels } from "./generators/barrels.js";
import { generatePackageJson } from "./generators/package-json.js";
import { generateTsconfig } from "./generators/tsconfig.js";
import { ensurePackageSrcIndex } from "./generators/package-src-index.js";
import { reapLegacyFolders } from "./generators/reap.js";
import { generateRootFiles } from "./generators/root-files.js";
import { generateArchitectureFiles } from "./generators/architecture-files.js";
import { generateApps } from "./generators/apps.js";
import { generateEslintConfig } from "./generators/eslint.js";
import { generateStubs } from "./generators/stubs.js";
import { generateCodecs } from "./generators/codecs.js";
import { generateCodecTests } from "./generators/codec-test.js";
import { generateCrossContext } from "./generators/cross-context.js";
import { generateSharedKernel } from "./generators/shared-kernel.js";
import { resetPortAnalysisMemo } from "./generators/port-analyzer.js";
import {
  MAX_BOUNDED_CONTEXTS,
  CodecTestGeneratorError,
  readOwnPlainProperty,
  validatePlainRecord,
} from "./domain/services/codec-sample-synthesizer.js";
import type { IsProxyDetector } from "./domain/services/proxy-detector.js";
import {
  buildDriftFiles,
  createEmptyResult,
  type GeneratorResult,
  type ProtectedRootFile,
  type SyncRunSummary,
} from "./results.js";
import type { Manifest } from "./types/manifest.js";
import { ensureDependenciesBuilt } from "./preflight.js";
import { exec } from "node:child_process";
import { promisify, types } from "node:util";
import {
  type GeneratorResults,
  mergeResult,
  mergeBarrelPasses,
  buildProtectedRootFiles,
} from "./sync-engine-helpers.js";
import {
  findWorkspaceRoot,
  loadManifest,
  validateManifest,
  type InitOptions,
} from "./sync-engine-init.js";

const execAsync = promisify(exec);

// Explicit injection of the domain layer's proxy-detection port (Lane HXS1):
// the engine (infrastructure) passes util.types.isProxy into every domain
// safe-read call on the untrusted manifest.
const isProxyDetector: IsProxyDetector = types.isProxy;

export interface SyncEngineOptions {
  targetRoot?: string;
  manifest?: Manifest;
  // Skips the turbo build and leaves it to the gate.
  noPreflight?: boolean;
  // Allows a self-regen run to start the project's build. Defaults to true for
  // in-process callers; the CLI passes it from --trust.
  trust?: boolean;
}

export class SyncEngine {
  private report = new MigrationReport();
  // PR-B1 (RCA #4): per-run mutation journal — pre-images of every file sync
  // touches, replayed in reverse on failure (see journal.ts). The lifetime is
  // one RUN, not one instance: run() re-news it on entry, so a reused engine
  // can never replay a previous run's pre-images into a later rollback.
  private journal = new SyncJournal();
  // B-1 (PR-B2 review): generators that failed-soft this run. Four generators
  // catch their own exceptions into `result.error` by contract (Wave-2e: skip
  // the package, do not abort the run) — but a swallowed failure plans zero
  // ops, so a run that could not even read a target still summarized as
  // `Total ops : 0` and the CLI exited 0: errors masqueraded as convergence,
  // silently breaking `--check`'s "exit 0 ⇒ converged" promise. Failures are
  // recorded at each production site (NOT off the merged rows — mergeResult
  // keeps only the first error, so row-level counting would under-report
  // multi-module failures), printed as FAILED rows under the summary, and
  // surfaced as `SyncRunSummary.errors` for cli.ts to turn into exit ≠ 0.
  // Per-run lifetime, same reset discipline as the journal.
  private failures: Array<{ row: string; message: string }> = [];
  private partialConfig: SyncFlags;
  private fullConfig: SyncConfig | null = null;
  private manifest: Manifest = {};
  private manifestMissing = false;
  private workspaceRoot: string = "";
  private readonly options?: SyncEngineOptions;

  constructor(flags: SyncFlags, options?: SyncEngineOptions) {
    this.partialConfig = flags;
    this.options = options;
  }

  private getInitOptions(): InitOptions {
    return {
      targetRoot: this.options?.targetRoot,
      manifest: this.options?.manifest,
    };
  }

  /** Workspace root and merged manifest the last `run()` worked on. */
  getWorkspace(): { root: string; manifest: Manifest } {
    return { root: this.workspaceRoot, manifest: this.manifest };
  }

  private getConfig(): SyncConfig {
    if (!this.fullConfig) {
      throw new Error("SyncEngine config not initialized. Call run() first.");
    }
    return this.fullConfig;
  }

  /**
   * Record a failed-soft generator result (B-1). Called at every site that
   * receives a GeneratorResult, including the ones that never set `error`
   * today — the check is one truthy test, and a future generator adopting the
   * catch-into-result contract is then surfaced without anyone remembering
   * this seam. `row` matches the summary-table label so the FAILED line and
   * the table read as one report.
   */
  private noteFailure(row: string, result: GeneratorResult): void {
    if (result.error) {
      this.failures.push({ row, message: result.error.message });
    }
  }

  private async ensureDirectories(): Promise<GeneratorResult> {
    const config = this.getConfig();
    const result = createEmptyResult();
    const { logger } = config;
    const layers = config.manifest.generator?.sync?.layers ?? {};
    const modules = config.manifest.bounded_contexts ?? [];

    for (const mod of modules) {
      if (!mod?.name) continue;

      if (
        mod.name.includes("..") ||
        mod.name.includes("/") ||
        mod.name.startsWith(".")
      ) {
        logger.warn(
          `Skipping invalid module name (potential path traversal): ${mod.name}`,
        );
        continue;
      }

      const moduleDir = path.join(this.workspaceRoot, "packages", mod.name);
      logger.info(
        `Ensuring directories for module: ${mod.name} at ${moduleDir}`,
      );

      // Directories only — barrels are single-owned by the recursive pass
      // (see ensureLayerFolders' doc; PR-B2 RCA #5), so no report recorder.
      const layerResult = await ensureLayerFolders(
        moduleDir,
        layers,
        config,
        mod.layers,
      );
      mergeResult(result, layerResult);
    }

    return result;
  }

  private async generateCoreArtifacts(): Promise<GeneratorResults> {
    const config = this.getConfig();
    const { logger } = config;
    const modules = config.manifest.bounded_contexts ?? [];

    const barrels = createEmptyResult();
    const pkgs = createEmptyResult();
    const tsconfigs = createEmptyResult();
    const eslint = createEmptyResult();
    const stubs = createEmptyResult();
    const codecs = createEmptyResult();

    for (const module of modules) {
      const moduleName = module.name;
      const moduleDir = path.join(this.workspaceRoot, "packages", moduleName);

      if (
        moduleName.includes("..") ||
        moduleName.includes("/") ||
        moduleName.startsWith(".")
      ) {
        logger.warn(
          `Skipping invalid module name (potential path traversal): ${moduleName}`,
        );
        continue;
      }

      logger.info(`Processing module: ${moduleName}`);

      const barrelResult = await generateBarrels(
        moduleDir,
        config,
        this.report,
      );
      const pkgResult = await generatePackageJson(
        moduleDir,
        moduleName,
        config,
        this.report,
      );
      const tsResult = await generateTsconfig(
        moduleDir,
        moduleName,
        config,
        this.report,
      );
      const srcIndexResult = await ensurePackageSrcIndex(
        moduleDir,
        config,
        this.report,
      );
      const eslintResult = await generateEslintConfig(
        moduleDir,
        moduleName,
        config,
        this.report,
      );
      const stubResult = await generateStubs(
        moduleDir,
        moduleName,
        config,
        this.report,
      );
      const codecResult = await generateCodecs(
        moduleDir,
        moduleName,
        config,
        this.report,
      );

      // B-1: collect failures per module, BEFORE mergeResult folds them into
      // the row aggregates (the merge keeps only the first error — counting
      // here keeps two failing modules = two failures, each with its module
      // named in the message).
      this.noteFailure("Barrels", barrelResult);
      this.noteFailure("package.json", pkgResult);
      this.noteFailure("tsconfig.json", tsResult);
      this.noteFailure("src/index.ts", srcIndexResult);
      this.noteFailure("ESLint", eslintResult);
      this.noteFailure("Stubs", stubResult);
      this.noteFailure("Codecs", codecResult);

      if (this.partialConfig.mode === "self-regen") {
        await reapLegacyFolders(moduleDir, config, this.report);
      }

      mergeResult(barrels, barrelResult);
      mergeResult(pkgs, pkgResult);
      mergeResult(tsconfigs, tsResult);
      mergeResult(tsconfigs, srcIndexResult);
      mergeResult(eslint, eslintResult);
      mergeResult(stubs, stubResult);
      mergeResult(codecs, codecResult);
    }

    return {
      rootFiles: createEmptyResult(),
      archFiles: createEmptyResult(),
      barrels,
      pkgs,
      tsconfigs,
      eslint,
      stubs,
      codecs,
      apps: createEmptyResult(),
      totalOps:
        barrels.totalOps +
        pkgs.totalOps +
        tsconfigs.totalOps +
        eslint.totalOps +
        stubs.totalOps +
        codecs.totalOps,
    };
  }

  /**
   * Lane H3: emit the adversarial codec tests under `<moduleDir>/__tests__/codecs/`
   * for every contract-bearing port. Mirrors the generateCoreArtifacts
   * per-module loop and failure discipline: each module's result is noted via
   * noteFailure("CodecTests", ...) BEFORE mergeResult folds it (merge keeps
   * only the first error), and the merged row feeds the run summary.
   */
  private async generateCodecTestArtifacts(): Promise<GeneratorResult> {
    const config = this.getConfig();
    const { logger } = config;
    const codecTests = createEmptyResult();

    // Report one typed CodecTests failure (noted BEFORE mergeResult, mirroring
    // the per-module loop) and stop the traversal.
    const fail = (error: CodecTestGeneratorError): GeneratorResult => {
      const failure = createEmptyResult();
      failure.error = error;
      failure.summary = `CodecTests failed: [${error.code}] ${error.message}`;
      this.noteFailure("CodecTests", failure);
      mergeResult(codecTests, failure);
      return codecTests;
    };

    // Bounded descriptor-based traversal of manifest.bounded_contexts: the
    // engine path must never touch raw accessors before the generator's
    // safe readers run, and invalid module names must surface as typed
    // CodecTests failures instead of being skipped silently.
    let contexts: unknown;
    try {
      contexts = readOwnPlainProperty(
        config.manifest,
        "bounded_contexts",
        isProxyDetector,
      );
    } catch (thrown) {
      return fail(
        thrown instanceof CodecTestGeneratorError
          ? thrown
          : new CodecTestGeneratorError(
              "HOSTILE_INPUT",
              "bounded_contexts",
              thrown instanceof Error ? thrown.message : String(thrown),
            ),
      );
    }
    if (contexts === undefined) return codecTests;
    // Fail-closed Proxy gate BEFORE Array.isArray and `.length`: reflection
    // on a Proxy would run its traps outside the boundary (Lane HXS1). A
    // detector that throws is a refusal too.
    let proxyRefused: boolean;
    try {
      proxyRefused = isProxyDetector(contexts) === true;
    } catch {
      proxyRefused = true;
    }
    if (proxyRefused) {
      return fail(
        new CodecTestGeneratorError(
          "HOSTILE_INPUT",
          "bounded_contexts",
          `bounded_contexts is a detectable Proxy (Proxies are refused before reflection)`,
        ),
      );
    }
    let isArray: boolean;
    try {
      isArray = Array.isArray(contexts);
    } catch {
      return fail(
        new CodecTestGeneratorError(
          "HOSTILE_INPUT",
          "bounded_contexts",
          `reflection threw while inspecting bounded_contexts (revoked Proxy)`,
        ),
      );
    }
    if (!isArray) {
      return fail(
        new CodecTestGeneratorError(
          "HOSTILE_INPUT",
          "bounded_contexts",
          `bounded_contexts must be a dense non-Proxy array`,
        ),
      );
    }
    let ctxLen: number;
    try {
      ctxLen = (contexts as unknown[]).length;
    } catch {
      return fail(
        new CodecTestGeneratorError(
          "HOSTILE_INPUT",
          "bounded_contexts",
          `reflection threw while reading the length of bounded_contexts`,
        ),
      );
    }
    if (ctxLen > MAX_BOUNDED_CONTEXTS) {
      return fail(
        new CodecTestGeneratorError(
          "HOSTILE_INPUT",
          "bounded_contexts",
          `bounded_contexts has ${ctxLen} entries, exceeding MAX_BOUNDED_CONTEXTS (${MAX_BOUNDED_CONTEXTS})`,
        ),
      );
    }
    for (let i = 0; i < ctxLen; i++) {
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(contexts, String(i));
      } catch {
        return fail(
          new CodecTestGeneratorError(
            "HOSTILE_INPUT",
            `bounded_contexts[${i}]`,
            `reflection threw while reading index ${i} of bounded_contexts`,
          ),
        );
      }
      if (!desc || desc.get !== undefined || desc.set !== undefined) {
        return fail(
          new CodecTestGeneratorError(
            "HOSTILE_INPUT",
            `bounded_contexts[${i}]`,
            `missing or accessor entry at index ${i} of bounded_contexts`,
          ),
        );
      }
      const entry = desc.value;
      try {
        validatePlainRecord(entry, isProxyDetector);
      } catch (thrown) {
        return fail(
          thrown instanceof CodecTestGeneratorError
            ? thrown
            : new CodecTestGeneratorError(
                "HOSTILE_INPUT",
                `bounded_contexts[${i}]`,
                thrown instanceof Error ? thrown.message : String(thrown),
              ),
        );
      }
      let moduleName: unknown;
      try {
        moduleName = readOwnPlainProperty(entry, "name", isProxyDetector);
      } catch (thrown) {
        return fail(
          thrown instanceof CodecTestGeneratorError
            ? thrown
            : new CodecTestGeneratorError(
                "HOSTILE_INPUT",
                `bounded_contexts[${i}].name`,
                thrown instanceof Error ? thrown.message : String(thrown),
              ),
        );
      }
      if (
        typeof moduleName !== "string" ||
        moduleName.length === 0 ||
        moduleName.includes("..") ||
        moduleName.includes("/") ||
        moduleName.startsWith(".")
      ) {
        // Invalid module names are a typed CodecTests failure — never a
        // silent skip.
        return fail(
          new CodecTestGeneratorError(
            "MALFORMED_CONTRACT",
            `bounded_contexts[${i}].name`,
            `bounded context at index ${i} has an invalid module name (non-string, empty, or a path-traversal shape)`,
          ),
        );
      }
      const moduleDir = path.join(this.workspaceRoot, "packages", moduleName);
      logger.info(`Generating codec tests for module: ${moduleName}`);
      const codecTestResult = await generateCodecTests(
        moduleDir,
        moduleName,
        config,
        this.report,
      );
      this.noteFailure("CodecTests", codecTestResult);
      mergeResult(codecTests, codecTestResult);
    }
    return codecTests;
  }

  async run(): Promise<SyncRunSummary> {
    resetPortAnalysisMemo();
    const { logger, dryRun, allowDirty, mode } = this.partialConfig;
    const start = Date.now();
    let gitStatusMs: number | null = null;
    let preflightMs: number | null = null;
    let linterMs: number | null = null;
    let lockFile: LockFile | null = null;

    // Fresh journal per run (PR-B1 review): both live callers construct a
    // fresh engine per invocation, but only this reset makes that structural —
    // a second run() on a reused instance would otherwise replay run-1
    // pre-images into run-2's rollback, restoring pre-run-1 state.
    this.journal = new SyncJournal();
    // Same structural reset for the failure list (B-1): a reused engine must
    // not carry run-1 failures into run-2's summary.
    this.failures = [];
    this.manifestMissing = false;

    logger.info(
      dryRun ? "[DRY-RUN MODE] Starting sync..." : "Starting sync...",
    );

    if (mode === "self-regen" && !allowDirty) {
      try {
        const gitStart = Date.now();
        const { stdout: gitStatus } = await execAsync(
          "git status --porcelain",
          {
            cwd: this.options?.targetRoot ?? process.cwd(),
          },
        );
        gitStatusMs = Date.now() - gitStart;
        if (gitStatus && gitStatus.trim().length > 0) {
          logger.error(
            "Git working tree is dirty. Commit or stash changes, or use --allow-dirty to proceed.",
          );
          // The thrown message is what the CLI surfaces as "Fatal sync error:
          // ..." — it must carry the --allow-dirty hint itself (F20), because
          // callers may not show the logger line above.
          throw new Error(
            "Dirty git tree — commit or stash changes, or re-run with --allow-dirty",
          );
        }
      } catch (gitErr) {
        if (gitErr instanceof Error) {
          if (gitErr.message.includes("not a git repository")) {
            logger.error("Git operation failed: not a git repository");
            throw new Error("Git operation failed: repository not found");
          }
          if ("code" in gitErr && gitErr.code === "ENOENT") {
            logger.error("Git operation failed: git command not found");
            throw new Error("Git operation failed: git not installed");
          }
          throw gitErr;
        }
        throw new Error("Git operation failed: unknown error");
      }
    } else if (mode === "external") {
      logger.info("Skipping git check (external mode)");
    } else {
      logger.warn("Skipping git clean check (--allow-dirty)");
    }

    try {
      const initOptions = this.getInitOptions();
      this.workspaceRoot = await findWorkspaceRoot(initOptions);
      const loaded = await loadManifest(
        this.workspaceRoot,
        this.partialConfig,
        initOptions,
      );
      this.manifest = loaded.manifest;
      this.manifestMissing = loaded.manifestMissing;
      validateManifest(this.manifest, this.partialConfig);

      const protectedRoot: ProtectedRootFile[] = [];
      this.fullConfig = {
        ...this.partialConfig,
        workspaceRoot: this.workspaceRoot,
        manifest: this.manifest,
        journal: this.journal,
        protectedRoot,
      } as const;

      if (!dryRun && mode === "self-regen") {
        lockFile = new LockFile(this.workspaceRoot);
        try {
          await lockFile.acquire();
        } catch (err) {
          // Distinguish lock contention from other errors
          if (
            err instanceof Error &&
            err.message.includes("Sync already in progress")
          ) {
            logger.error("Sync aborted: another sync is in progress");
            throw new Error("Sync aborted: another sync is in progress");
          }
          // Other errors (permission, I/O, etc) should not be masked
          logger.error(
            `Lock acquire failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          throw err;
        }
      }

      if (mode === "self-regen") {
        const preflightStart = Date.now();
        await ensureDependenciesBuilt(this.fullConfig!, {
          skip: this.options?.noPreflight,
          trust: this.options?.trust ?? true,
        });
        preflightMs = Date.now() - preflightStart;
      } else {
        logger.info("Skipping preflight build (external mode)");
      }

      const generatorsStart = Date.now();
      const rootFilesResult = await generateRootFiles(
        this.fullConfig,
        this.report,
      );
      this.noteFailure("RootFiles", rootFilesResult);
      const archFilesResult = await generateArchitectureFiles(
        this.fullConfig,
        this.report,
      );
      this.noteFailure("ArchFiles", archFilesResult);
      const layerResult = await this.ensureDirectories();
      this.noteFailure("Layers", layerResult);

      const coreResults = await this.generateCoreArtifacts();
      // Lane H3: adversarial codec tests (after the H2 codecs so the emitted
      // imports resolve against freshly generated codec modules).
      const codecTests = await this.generateCodecTestArtifacts();
      const { pkgs, tsconfigs, eslint, stubs, codecs } = coreResults;
      const firstPassBarrels = coreResults.barrels;
      const appsResult = await generateApps(this.fullConfig, this.report);
      this.noteFailure("Apps", appsResult);
      // Cross-context transport (Phase 3a): bespoke event-bus ports + adapters +
      // shared contracts. Runs after apps and before the pass-2 barrels (disk-based,
      // so they re-export the emitted files). A context may declare the same port
      // or adapter in its layers: generateStubs reads the same plan and does not
      // write a stub that would export its name a second time.
      const crossContextResult = await generateCrossContext(
        this.fullConfig,
        this.report,
      );
      this.noteFailure("CrossContext", crossContextResult);
      // Shared Result kernel (#246): ensure `@{scope}/shared` exports `Result`
      // for the generic use-case stub. Before pass-2 barrels so they re-export it.
      const sharedKernelResult = await generateSharedKernel(
        this.fullConfig,
        this.report,
      );
      this.noteFailure("SharedKernel", sharedKernelResult);

      const secondPassBarrels = createEmptyResult();
      const modules = this.fullConfig.manifest.bounded_contexts ?? [];
      for (const module of modules) {
        const moduleName = module.name;
        if (
          !moduleName ||
          moduleName.includes("..") ||
          moduleName.includes("/") ||
          moduleName.startsWith(".")
        ) {
          continue;
        }
        const moduleDir = path.join(this.workspaceRoot, "packages", moduleName);
        const pass2 = await generateBarrels(
          moduleDir,
          this.fullConfig,
          this.report,
        );
        this.noteFailure("Barrels", pass2);
        mergeResult(secondPassBarrels, pass2);
      }
      const barrels = mergeBarrelPasses(firstPassBarrels, secondPassBarrels);
      const generatorsMs = Date.now() - generatorsStart;

      // Ordered rows for the per-generator summary below — also the single
      // source for the run-level aggregate (PR-B2): adding a generator here
      // keeps the printed table, the Total-ops line and the returned
      // SyncRunSummary in lockstep.
      const rows: ReadonlyArray<readonly [string, GeneratorResult]> = [
        ["RootFiles", rootFilesResult],
        ["ArchFiles", archFilesResult],
        ["Layers", layerResult],
        ["Barrels", barrels],
        ["CrossContext", crossContextResult],
        ["SharedKernel", sharedKernelResult],
        ["package.json", pkgs],
        ["tsconfig.json", tsconfigs],
        ["ESLint", eslint],
        ["Stubs", stubs],
        ["Codecs", codecs],
        ["CodecTests", codecTests],
        ["Apps", appsResult],
      ];
      const runSummary: SyncRunSummary = {
        created: 0,
        updated: 0,
        deleted: 0,
        unchanged: 0,
        skipped: 0,
        totalOps: 0,
        errors: this.failures.length,
        manifestMissing: this.manifestMissing,
        durationMs: 0,
      };
      for (const [, r] of rows) {
        runSummary.created += r.created.length;
        runSummary.updated += r.updated.length;
        runSummary.deleted += r.deleted.length;
        runSummary.unchanged += r.unchanged.length;
        runSummary.skipped += r.skipped.length;
        runSummary.totalOps += r.totalOps;
      }
      runSummary.files = buildDriftFiles(rows, this.workspaceRoot);
      runSummary.protectedRoot = buildProtectedRootFiles(protectedRoot);

      if (mode === "self-regen") {
        const linterStart = Date.now();
        await runArchLinter(this.fullConfig);
        linterMs = Date.now() - linterStart;
        await this.report.writeReport(this.fullConfig!);
      } else {
        logger.info("Skipping arch-linter and report (external mode)");
      }

      const duration = Date.now() - start;
      runSummary.durationMs = duration;
      runSummary.phaseTimingsMs = {
        gitStatus: gitStatusMs,
        preflight: preflightMs,
        generators: generatorsMs,
        linter: linterMs,
      };

      if (this.failures.length === 0) {
        logger.info("\nSync completed successfully.");
      } else {
        // B-1: a run with failed-soft generators must not read as a success —
        // pre-review this line printed "successfully" over a tree that was
        // never fully planned.
        logger.error(
          `\nSync completed with ${this.failures.length} generator failure(s) — see the FAILED row(s) below.`,
        );
      }
      logger.info(
        `Processed ${this.manifest.bounded_contexts?.length ?? 0} modules in ${duration}ms`,
      );
      logger.info(`\n=== Generator Summary ===`);
      // PR-B2 (RCA #5): the table now carries all five buckets. `created`/
      // `updated`/`deleted` are actual (or dry-run-planned) mutations;
      // `unchanged` is content already converged; `skipped` is deliberately
      // left alone (protected / out of scope / preserve-if-exists).
      for (const [label, r] of rows) {
        logger.info(
          `• ${label} : ${r.created.length} created, ${r.updated.length} updated, ${r.deleted.length} deleted, ${r.unchanged.length} unchanged, ${r.skipped.length} skipped`,
        );
      }
      // B-1: failed-soft generators get a FAILED line right under the table
      // they are missing from — a failed generator contributes no buckets and
      // no ops, so these lines plus `errors` in the returned summary are the
      // only trace (cli.ts turns `errors > 0` into a non-zero exit).
      for (const f of this.failures) {
        logger.error(`• ${f.row} : FAILED — ${f.message}`);
      }
      logger.info(`• Total ops : ${runSummary.totalOps}`);
      logger.info(`\n=== Phase Timings ===`);
      const phaseTimingRows: ReadonlyArray<readonly [string, number | null]> = [
        ["git status", gitStatusMs],
        ["preflight", preflightMs],
        ["generators", generatorsMs],
        ["linter", linterMs],
      ];
      for (const [label, value] of phaseTimingRows) {
        const formatted = value === null ? "skipped" : `${value}ms`;
        logger.info(`• ${label} : ${formatted}`);
      }
      return runSummary;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown sync error";
      logger.error(`Sync failed: ${message}`);
      // PR-B1 (RCA #4): scoped, journaled rollback. The old handler ran
      // `git reset --hard HEAD && git clean -fd` against the WHOLE workspace
      // root — destroying the user's uncommitted work and every untracked
      // file in the tree (including files sync never touched), in both modes,
      // even under --allow-dirty. The journal replay below restores exactly
      // the files sync mutated, and nothing else, with no git dependency at
      // all (external targets need not be git repositories).
      if (!dryRun) {
        if (this.journal.size === 0) {
          logger.info(
            "No files were touched before the failure — nothing to roll back.",
          );
        } else if (allowDirty) {
          // Never mutate a tree we were told was dirty: the failure may stem
          // from the dirty state itself, and an automated "fix" on top of
          // uncommitted user work compounds unpredictability. Report what was
          // touched and leave the tree as-is (exit ≠0 via the rethrow below).
          logger.warn(
            `Sync failed after touching ${this.journal.size} path(s) — NO rollback under --allow-dirty; the tree is left as-is:`,
          );
          for (const line of this.journal.describeEntries(this.workspaceRoot)) {
            logger.warn(`  ${line}`);
          }
        } else {
          logger.info(
            `Rolling back ${this.journal.size} journaled path(s) (inverse-ops; never git reset/clean)...`,
          );
          const outcome = await this.journal.rollback(
            logger,
            this.workspaceRoot,
          );
          if (outcome.failures.length === 0) {
            logger.info(
              `Rollback completed: ${outcome.restored}/${outcome.attempted} path(s) restored.`,
            );
          } else {
            // Best-effort replay already restored what it could; report the
            // rest path-by-path. Deliberately NOT escalating to a git-wide
            // reset — that is the data-loss class this journal removes.
            for (const f of outcome.failures) {
              logger.error(
                `Rollback failed for ${path.relative(this.workspaceRoot, f.path)}: intended to ${f.intended} — ${f.error}`,
              );
            }
            logger.error(
              `Rollback incomplete: ${outcome.failures.length} of ${outcome.attempted} path(s) NOT restored — inspect the paths above.`,
            );
          }
        }
      }
      // Always rethrow — exit-code decisions belong to the caller (cli.ts sets
      // process.exitCode; the wizard's external-sync-engine adapter maps the
      // throw to a Result). The previous in-engine process.exit(1) skipped the
      // finally-block lock release, killed the host process in external mode,
      // and silently swallowed dry-run failures (exit 0).
      throw err;
    } finally {
      if (lockFile) {
        try {
          await lockFile.release();
        } catch (releaseErr) {
          logger.warn(
            `Lock release failed: ${releaseErr instanceof Error ? releaseErr.message : releaseErr}`,
          );
        }
      }
    }
  }
}
