import type {
  AssembledManifest,
  ValidationReport,
  NormalizedPrompt,
  DomainAnalysis,
  PortMap,
  AdapterBindings,
} from "../../../../domain/value-objects/pipeline-state";
import { normalizeContextName } from "../../../../domain/index";
import {
  dedupeAdapterNames,
  type RenamedAdapter,
} from "../../../../domain/manifest/dedupe-adapter-names";
import { countManifestEntities } from "../../../../domain/manifest/count-manifest-entities";
import {
  MAX_REPAIR_OPS,
  parseRepairOps,
  applyManifestOps,
  type ManifestObject,
} from "../../../../domain/manifest/apply-repair-ops";
import type { ExecuteManifestAssemblyUseCase } from "../execute-manifest-assembly.use-case";
import type { ExecuteManifestRepairUseCase } from "../execute-manifest-repair.use-case";
import type {
  StructuredConfig,
  StructuredConfigGenerationCallbacks,
} from "./types";
import { buildClassificationFromConfig } from "./classification";
import { buildContextMappingsFromConfig } from "./context-mappings";
import { summarizeError, collectMalformedManifestEntries } from "./sanitize";
import {
  buildPreDefinedPortMap,
  buildPreDefinedAdapterBindings,
} from "./pre-defined-maps";
import {
  evaluateRepairGate,
  countDomainMembers,
  manifestContextNames,
  type ManifestRepairSummary,
  type EntityCounts,
} from "./repair-gate";
import { structuralManifestErrors } from "./structural-errors";
import { rekeyDomainAnalysisToManifest } from "./rekey";

/**
 * Stage 7, moved out of the use case's `execute()`: the caller decides whether
 * to run it and takes back the manifest, report and repair summary.
 */
export async function runStage7Repair({
  stage7,
  stage5,
  callbacks,
  assembledManifest,
  baselineReport,
  finalReport: incomingReport,
  mergedPortMap,
  mergedAdapterBindings,
  normalizedPrompt,
  domainAnalysis,
}: {
  stage7: ExecuteManifestRepairUseCase;
  stage5: ExecuteManifestAssemblyUseCase;
  callbacks: StructuredConfigGenerationCallbacks | undefined;
  assembledManifest: AssembledManifest;
  baselineReport: ValidationReport;
  finalReport: ValidationReport;
  mergedPortMap: PortMap;
  mergedAdapterBindings: AdapterBindings;
  normalizedPrompt: NormalizedPrompt;
  domainAnalysis: DomainAnalysis;
}): Promise<{
  finalManifest: AssembledManifest;
  finalReport: ValidationReport;
  repair: ManifestRepairSummary | undefined;
}> {
  let finalManifest = assembledManifest;
  let finalReport = incomingReport;
  let repair: ManifestRepairSummary | undefined;

  // neMotronBefore: the reviewer-visible error count (used only for the
  // "Stage 6 found N errors" chip — NOT for the gate, which uses the
  // deterministic count below to avoid LLM non-determinism).
  const neMotronBefore = baselineReport.errors.length;
  const warningsBefore = baselineReport.warnings.length;
  const beforeParsed =
    (assembledManifest.parsedObject as Record<string, unknown>) ?? {};
  const beforeCounts: EntityCounts = {
    ...countManifestEntities(beforeParsed),
    domainEntityCount: countDomainMembers(beforeParsed),
    contextNames: manifestContextNames(beforeParsed),
  };
  // Deterministic baseline: R01–R09 structural errors. Measure on the SAME
  // construction path as the post-repair count below — reassemble the
  // ORIGINAL manifest (buildPreDefinedPortMap), NOT the Stage-3 in-memory
  // mergedPortMap. The two disagree for an unchanged manifest: the rendered
  // manifest carries only port NAMES, so buildPreDefinedPortMap re-INFERS each
  // port's type from its name instead of reading Stage 3's explicit `type` —
  // e.g. an AI-derived repository port whose name doesn't look like one
  // re-reads as non-repository, a phantom R03. Comparing the Stage-3 basis
  // (before) against the reassembled basis (after) made a no-op repair look
  // like it ADDED structural errors (prod: 2→13 from one edit), so the gate
  // rejected every repair. Reassembling BOTH sides cancels that reconstruction
  // loss, so the gate sees only the repair's true delta. Falls back to the
  // merged structures if the baseline reassembly fails (keepOriginal-safe).
  const baselineReassembled = reassembleRepairedManifest(
    stage5,
    assembledManifest.parsedObject as unknown as StructuredConfig,
    { stage0: normalizedPrompt, stage1: domainAnalysis },
  );
  const deterministicBefore = baselineReassembled.success
    ? structuralManifestErrors(
        baselineReassembled.portMap,
        baselineReassembled.adapterBindings,
        beforeParsed,
      ).length
    : structuralManifestErrors(
        mergedPortMap,
        mergedAdapterBindings,
        beforeParsed,
      ).length;

  // A context-name change is only a legitimate repair when the baseline had
  // an R01 (banned-name) finding — the one rule whose fix renames a context.
  // Otherwise the gate requires the context-name SET preserved, rejecting a
  // count-preserving swap (delete A, add C). PR #344 review (qodo).
  const allowContextRename = baselineReport.errors.some((e) =>
    /^\[R01\]/.test(e),
  );
  const keepOriginal = (): ManifestRepairSummary => ({
    attempted: true,
    applied: false,
    errorsBefore: deterministicBefore,
    errorsAfter: deterministicBefore,
    warningsBefore,
    warningsAfter: warningsBefore,
  });

  callbacks?.onChunk?.(
    `Stage 6 found ${neMotronBefore} error${neMotronBefore !== 1 ? "s" : ""} — handing off to the reviewer model for Stage 7 verify-and-repair`,
  );
  // Repair operates on the assembled MANIFEST (which carries the ports), NOT
  // the raw config — for AI-generated-port specs the config has no ports, so
  // a config-level repair reconstructs to an empty manifest and is always
  // rejected. See docs/planning/stage7-repair-rca-and-remediation.md.
  const repaired = await stage7.execute(
    assembledManifest.yaml || "",
    baselineReport,
    callbacks?.onChunk,
    callbacks?.onStageTelemetry,
  );

  if (!repaired.success) {
    callbacks?.onChunk?.(
      "Stage 7 · Repair model call failed — keeping the original manifest",
    );
    repair = keepOriginal();
  } else {
    // The reviewer emits a small JSON OP-LIST (follow-up C), not a manifest.
    // We apply the ops DETERMINISTICALLY to the original manifest — no whole
    // artifact to mis-shape, no small edits to "drop". See RCA doc §8.
    const outputSnippet = repaired.value
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    const parsedOps = parseRepairOps(repaired.value);
    const rejected = parsedOps.rejected;
    let ops = parsedOps.ops;

    // Drop unjustified rename-context ops BEFORE applying. The gate would
    // reject an unjustified rename anyway — but applying it alongside good
    // additive ops makes the gate reject the WHOLE batch, so one gratuitous
    // rename (common LLM behavior) would zero out the legitimate fixes.
    if (!allowContextRename) {
      const renameCount = ops.filter((o) => o.op === "rename-context").length;
      if (renameCount > 0) {
        ops = ops.filter((o) => o.op !== "rename-context");
        callbacks?.onChunk?.(
          `Stage 7 · ⚠ dropped ${renameCount} unjustified rename-context op${renameCount !== 1 ? "s" : ""} (no R01 finding warrants a rename)`,
        );
      }
    }

    if (ops.length === 0) {
      callbacks?.onChunk?.(
        parsedOps.overLimit
          ? `Stage 7 · Repair proposed more than ${MAX_REPAIR_OPS} edits — keeping the original manifest`
          : "Stage 7 · Repair proposed no actionable edits — keeping the original manifest",
      );
      callbacks?.onChunk?.(
        `Stage 7 · (diagnostic) output began: ${outputSnippet}`,
      );
      repair = keepOriginal();
    } else {
      // Only meaningful once we have a usable op-list: invalid items inside a
      // parsed array (a fully unparseable blob is covered by the snippet above).
      if (rejected.length > 0) {
        callbacks?.onChunk?.(
          `Stage 7 · ⚠ ignored ${rejected.length} unrecognized item${rejected.length !== 1 ? "s" : ""} in the op-list`,
        );
      }
      callbacks?.onChunk?.("Stage 7 · Applying repair edits…");
      try {
        const applyResult = applyManifestOps(
          (assembledManifest.parsedObject as ManifestObject) ?? {},
          ops,
        );
        if (applyResult.skipped.length > 0) {
          const sample = applyResult.skipped
            .slice(0, 3)
            .map((s) => `${s.op.op} (${s.reason})`)
            .join("; ");
          callbacks?.onChunk?.(
            `Stage 7 · ⚠ ${applyResult.skipped.length} edit${applyResult.skipped.length !== 1 ? "s" : ""} not applied: ${sample}`,
          );
        }
        if (applyResult.applied === 0) {
          callbacks?.onChunk?.(
            `Stage 7 · No edits applied (all ${ops.length} skipped) — keeping the original manifest`,
          );
          repair = keepOriginal();
        } else {
          // Re-assemble the repaired manifest (stages 2–5 only; no second
          // LLM Stage-6 call — the gate uses structuralManifestErrors instead).
          const reassembled = reassembleRepairedManifest(
            stage5,
            applyResult.manifest as unknown as StructuredConfig,
            { stage0: normalizedPrompt, stage1: domainAnalysis },
          );
          if (!reassembled.success) {
            callbacks?.onChunk?.(
              `Stage 7 · Re-assembly failed — keeping the original manifest (${summarizeError(reassembled.error)})`,
            );
            repair = keepOriginal();
          } else {
            const afterParsed =
              (reassembled.manifest.parsedObject as Record<string, unknown>) ??
              {};
            // Deterministic structural re-count (R01–R09). Replaces the
            // previous second Stage-6 LLM call, removing the non-determinism
            // that caused 2→11 swings and the hidden ~53s latency.
            const afterStructuralErrors = structuralManifestErrors(
              reassembled.portMap,
              reassembled.adapterBindings,
              afterParsed,
            );
            const deterministicAfter = afterStructuralErrors.length;
            const afterCounts: EntityCounts = {
              ...countManifestEntities(afterParsed),
              domainEntityCount: countDomainMembers(afterParsed),
              contextNames: manifestContextNames(afterParsed),
            };
            const gate = evaluateRepairGate({
              errorsBefore: deterministicBefore,
              errorsAfter: deterministicAfter,
              before: beforeCounts,
              after: afterCounts,
              allowContextRename,
            });

            repair = {
              attempted: true,
              applied: gate.applied,
              errorsBefore: deterministicBefore,
              errorsAfter: deterministicAfter,
              warningsBefore,
              warningsAfter: warningsBefore,
            };

            if (gate.applied) {
              finalManifest = reassembled.manifest;
              // Report = deterministic R01–R09 on the REPAIRED manifest, MERGED
              // with the original review's NON-structural findings (R10–R18
              // errors + all warnings). The repair only changed structure, so
              // those are not stale; only the R01–R09 errors are superseded by
              // the recount. Replacing the whole report with structural-only
              // dropped the reviewer's warnings + semantic findings on accept —
              // an accept-vs-reject regression (reject keeps the full report).
              // (R16–R18 on a newly added/renamed port can be marginally stale;
              // acceptable vs a total drop — recompute via
              // collectPortQualityIssues if that becomes a problem.)
              // Strip the structural rules the deterministic recount
              // RE-PRODUCES (R01–R07, R09) and replace them with
              // afterStructuralErrors. R08 is NOT stripped: the assembler
              // always fills system/scope (extractScope + the workspaceName
              // fallback), so deterministic R08 never fires post-assembly —
              // stripping the LLM's R08 would silently drop it and flip
              // passed→true. Preserve it (with R10–R18 + warnings).
              // Also strip the ORIGINAL manifest's schema-violation errors:
              // they describe the pre-repair manifest that we're replacing,
              // and the repaired manifest's own issues are re-added via
              // `repairSchemaIssues` below. Keeping the stale ones would hold
              // `passed: false` for a repaired manifest that is actually
              // clean (CodeRabbit/qodo #407).
              const preservedErrors = finalReport.errors.filter(
                (e) =>
                  !/^\[R0[1-7]\]|^\[R09\]/.test(e) &&
                  !e.startsWith("Manifest schema violation:"),
              );
              // Surface any adapter renames the repair-path dedupe made, the
              // same way the initial Stage-5 pass does — so an accepted repair
              // that introduced (and we resolved) a collision is visible.
              const repairRenameWarnings = reassembled.adapterRenames.map(
                (r) =>
                  `Renamed adapter '${r.from}' in context '${r.contextName}' to '${r.to}' to keep adapter names globally unique (R12).`,
              );
              // The repaired manifest went through the same Stage-5 schema
              // gate — carry ITS advisories/issues, since it replaces the
              // original whose gate outcomes were merged above.
              const repairSchemaAdvisories =
                reassembled.manifest.schemaAdvisories ?? [];
              const repairSchemaIssues = (
                reassembled.manifest.schemaIssues ?? []
              ).map((issue) => `Manifest schema violation: ${issue}`);
              // Drop the ORIGINAL manifest's schema advisories before
              // appending the repaired manifest's — otherwise a repaired
              // manifest carries both the pre-repair and post-repair
              // advisory for the same field (stale/duplicated). They were
              // merged into `finalReport.warnings` via `assemblyAdvisories`,
              // so they're exactly `assembledManifest.schemaAdvisories`.
              const originalSchemaAdvisories = new Set(
                assembledManifest.schemaAdvisories ?? [],
              );
              const carriedWarnings = finalReport.warnings.filter(
                (w) => !originalSchemaAdvisories.has(w),
              );
              finalReport = {
                errors: [
                  ...afterStructuralErrors,
                  ...preservedErrors,
                  ...repairSchemaIssues,
                ],
                warnings: [
                  ...carriedWarnings,
                  ...repairRenameWarnings,
                  ...repairSchemaAdvisories,
                ],
                passed:
                  afterStructuralErrors.length === 0 &&
                  preservedErrors.length === 0 &&
                  repairSchemaIssues.length === 0,
              };
              for (const warning of repairRenameWarnings) {
                callbacks?.onChunk?.(`Stage 7 · ${warning}`);
              }
              callbacks?.onChunk?.(
                `Stage 7 · Applied ${applyResult.applied} edit${applyResult.applied !== 1 ? "s" : ""} · repaired ${deterministicBefore - deterministicAfter} of ${deterministicBefore} structural finding${deterministicBefore !== 1 ? "s" : ""} — ${deterministicAfter} remain`,
              );
            } else if (gate.reason === "no-error-reduction") {
              // RCA §8 outcome (4): edits applied cleanly but didn't move the
              // findings. Surface before/after structure so it's diagnosable
              // (a no-op edit vs an applied-but-wrong one).
              callbacks?.onChunk?.(
                `Stage 7 · ${applyResult.applied} edit${applyResult.applied !== 1 ? "s" : ""} applied but findings not reduced (${deterministicAfter} after vs ${deterministicBefore} before) — keeping the original. before ${beforeCounts.portCount}p/${beforeCounts.adapterCount}a, after ${afterCounts.portCount}p/${afterCounts.adapterCount}a`,
              );
            } else {
              callbacks?.onChunk?.(
                "Stage 7 · Repaired manifest shrank or drifted (contexts/ports/adapters) — keeping the original",
              );
            }
          }
        }
      } catch (applyError) {
        callbacks?.onChunk?.(
          `Stage 7 · Could not apply the repair edits — keeping the original (${summarizeError(applyError)})`,
        );
        callbacks?.onChunk?.(
          `Stage 7 · (diagnostic) output began: ${outputSnippet}`,
        );
        repair = keepOriginal();
      }
    }
  }

  return { finalManifest, finalReport, repair };
}

/**
 * Re-assemble a repaired MANIFEST for Stage 7. The manifest carries
 * `layers.application.ports` as string names (see draft-to-manifest.transform),
 * so buildPreDefinedPortMap reconstructs the real ports — unlike the raw
 * config, which for AI-generated-port specs has none. Classification (stage2),
 * context mappings and apps are all REBUILT from the repaired manifest so a
 * repair that renamed a context is validated faithfully and the re-assembled
 * manifest doesn't carry stale mapping endpoints from the original inputs
 * (PR #344 review). Only stage0 (intent / runtime concerns) and stage1 (domain
 * analysis, re-keyed to the repaired names) are reused, since a name-only
 * manifest can't reconstruct the domain model.
 *
 * Returns the assembled manifest plus the intermediate portMap/adapterBindings
 * so the DETERMINISTIC gate can check structural errors without a second LLM
 * call (the previous Stage-6 re-validation here caused the 2→11 non-determinism
 * swing and ~53s hidden latency — see docs/planning/stage7-deterministic-repair-gate.md).
 */
function reassembleRepairedManifest(
  stage5: ExecuteManifestAssemblyUseCase,
  repairedManifest: StructuredConfig,
  base: {
    stage0: NormalizedPrompt;
    stage1: DomainAnalysis;
  },
):
  | {
      success: true;
      manifest: AssembledManifest;
      portMap: PortMap;
      adapterBindings: AdapterBindings;
      adapterRenames: RenamedAdapter[];
      discarded: Array<{ context: string; kind: string; raw: unknown }>;
    }
  | { success: false; error: unknown } {
  try {
    // Port/adapter entries the repair model emitted in a shape we couldn't turn
    // into a name (reported by the caller; the builders below skip them).
    const discarded = collectMalformedManifestEntries(repairedManifest);
    // Track context renames so Stage-5 re-attaches each context's domain model
    // (a rename otherwise orphans it — see rekeyDomainAnalysisToManifest).
    const stage1 = rekeyDomainAnalysisToManifest(base.stage1, repairedManifest);
    const classification = buildClassificationFromConfig(
      repairedManifest,
      stage1,
    );
    const portMap = buildPreDefinedPortMap(repairedManifest);
    // Dedupe again on the repaired bindings: a repair can add adapters
    // (add-adapter ops) whose names collide with existing ones, and the
    // deterministic gate (R01–R09) does NOT enforce R12 — so without this an
    // accepted repair could re-introduce the adapter-name collision the
    // pre-Stage-5 dedupe removed. Same helper, same guarantee, on the repaired
    // assembly path.
    const adapterDedup = dedupeAdapterNames(
      buildPreDefinedAdapterBindings(repairedManifest, portMap),
    );
    const adapterBindings = adapterDedup.adapterBindings;
    // Derive mappings + apps from the REPAIRED manifest (not the original inputs)
    // so a renamed context doesn't leave the re-assembled manifest with mapping
    // endpoints pointing at the old name. Filter mappings to the repaired
    // manifest's own contexts, mirroring the first assembly pass's guard.
    const knownContextNorms = new Set(
      repairedManifest.bounded_contexts.flatMap((ctx) => {
        const names = [normalizeContextName(ctx.name)];
        if (ctx.short) names.push(normalizeContextName(ctx.short));
        return names;
      }),
    );
    const contextMappings = buildContextMappingsFromConfig(
      repairedManifest,
    ).filter(
      (m) =>
        knownContextNorms.has(normalizeContextName(m.upstream)) &&
        knownContextNorms.has(normalizeContextName(m.downstream)),
    );
    const apps = repairedManifest.apps ?? [];
    const manifest = stage5.execute({
      stage0: base.stage0,
      stage1,
      stage2: classification,
      stage3: portMap,
      stage4: adapterBindings,
      contextMappings,
      apps,
    });
    return {
      success: true,
      manifest,
      portMap,
      adapterBindings,
      adapterRenames: adapterDedup.renamed,
      discarded,
    };
  } catch (e) {
    return { success: false, error: e };
  }
}
