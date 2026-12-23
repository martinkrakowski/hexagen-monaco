import type { SendStructuredRequestPort } from "@hexagen/local-llm/client";
import type {
  DomainAnalysis,
  ClassificationResult,
  AssembledManifest,
  ValidationReport,
  NormalizedPrompt,
  ContextMappingEntry,
  AcceptedContext,
  PortMap,
  ContextPorts,
  AdapterBindings,
} from "../../../domain/value-objects/pipeline-state";
import { normalizeContextName } from "../../../domain/index";
import { synthesizeMissingRepositoryPorts } from "../../../domain/manifest/synthesize-repository-ports";
import { synthesizeMissingInboundPorts } from "../../../domain/manifest/synthesize-inbound-ports";
import { filterToRequestedContexts } from "../../../domain/manifest/filter-stage-output";
import {
  dedupeAdapterNames,
  type RenamedAdapter,
} from "../../../domain/manifest/dedupe-adapter-names";
import { ExecutePortMappingUseCase } from "./execute-port-mapping.use-case";
import { ExecuteAdapterAssignmentUseCase } from "./execute-adapter-assignment.use-case";
import { ExecuteManifestAssemblyUseCase } from "./execute-manifest-assembly.use-case";
import {
  ExecuteValidationReviewUseCase,
  type Stage6ReviewerConfig,
} from "./execute-validation-review.use-case";
import { ExecuteManifestRepairUseCase } from "./execute-manifest-repair.use-case";
import type { PromptVariables } from "../../../domain/prompts/generate-manifest.prompt";
import type { StageTelemetry } from "../../../domain/value-objects/stage-telemetry";
import { stageSummary } from "../../../domain/value-objects/stage-telemetry";
import { CONTEXT_TYPE_CRITERIA } from "../../../domain/prompts/classify-context-type.prompt";
import type { DecisionAdvicePort } from "../../ports/out/decision-advice.port";
import type {
  ContextTypeAdviceMode,
  ContextTypeAnswerRecord,
  ContextTypeReceipt,
  ContextTypeTodaySource,
  DecisionAdviceField,
  DecisionAdviceRequest,
  DecisionAdviceResult,
  DecisionQuestions,
  DecisionReceipt,
} from "../../../domain/decision-advice";
import type { TransactionManagerPort } from "@hexagen/transaction-system";
import type { ClassifyContextTypeUseCase } from "./classify-context-type.use-case";
import { STAGE3_ESCALATION_CONFIG } from "./retry-with-escalation";
import { countManifestEntities } from "../../../domain/manifest/count-manifest-entities";
import {
  parseRepairOps,
  applyManifestOps,
  type ManifestObject,
} from "../../../domain/manifest/apply-repair-ops";
import type { StructuredConfig } from "./structured-config/types";
import { parseStructuredConfig } from "./structured-config/parse";
import { buildNormalizedPromptFromConfig } from "./structured-config/normalized-prompt";
import { buildDomainAnalysisFromConfig } from "./structured-config/domain-analysis";
import { buildClassificationFromConfig } from "./structured-config/classification";
import { buildContextMappingsFromConfig } from "./structured-config/context-mappings";
import {
  ctxHasPreDefinedPorts,
  ctxHasPreDefinedAdapters,
  lookupUseCases,
} from "./structured-config/context-predicates";
import {
  inferInboundPortType,
  deriveOutboundPortsFromConfig,
} from "./structured-config/port-inference";
import {
  summarizeError,
  collectMalformedManifestEntries,
  sanitizeBannedContextNames,
} from "./structured-config/sanitize";
import {
  detectSharedPortOwnership,
  buildPreDefinedPortMap,
  buildPreDefinedAdapterBindings,
} from "./structured-config/pre-defined-maps";
import {
  type ManifestRepairSummary,
  type EntityCounts,
  countDomainMembers,
  manifestContextNames,
  evaluateRepairGate,
  stripReconstructionArtifacts,
} from "./structured-config/repair-gate";
import { structuralManifestErrors } from "./structured-config/structural-errors";
import { rekeyDomainAnalysisToManifest } from "./structured-config/rekey";
export type {
  StructuredConfigContext,
  StructuredConfig,
} from "./structured-config/types";
export { parseStructuredConfig } from "./structured-config/parse";
export { StructuredConfigShapeError } from "./structured-config/shape";
export { normalizeDialect } from "./structured-config/dialect";
export { buildNormalizedPromptFromConfig } from "./structured-config/normalized-prompt";
export { buildDomainAnalysisFromConfig } from "./structured-config/domain-analysis";
export {
  inferContextTypeWithConfidence,
  inferContextType,
  buildClassificationFromConfig,
} from "./structured-config/classification";
export { buildContextMappingsFromConfig } from "./structured-config/context-mappings";
export {
  inferInboundPortType,
  inferOutboundPortType,
  deriveOutboundPortsFromConfig,
} from "./structured-config/port-inference";
export {
  coercePortName,
  collectMalformedManifestEntries,
  sanitizeBannedContextNames,
} from "./structured-config/sanitize";
export {
  detectSharedPortOwnership,
  buildPreDefinedPortMap,
  buildPreDefinedAdapterBindings,
} from "./structured-config/pre-defined-maps";
export type { ManifestRepairSummary } from "./structured-config/repair-gate";
export {
  evaluateRepairGate,
  stripReconstructionArtifacts,
} from "./structured-config/repair-gate";
export { structuralManifestErrors } from "./structured-config/structural-errors";
export { rekeyDomainAnalysisToManifest } from "./structured-config/rekey";

export interface StructuredConfigGenerationCallbacks {
  onProgress?: (stage: number, durationMs: number) => void;
  onError?: (stage: number, error: string, durationMs?: number) => void;
  onChunk?: (chunk: string) => void;
  /** Called at completion of each stage with full telemetry. See Phase P17. */
  onStageTelemetry?: (telemetry: StageTelemetry) => void;
  /** Fired once, between Stage-5 assembly and the Stage-6 LLM review, with the
   * freshly assembled manifest — lets a streaming route surface the manifest
   * to the client while validation is still running (Stage-6 Part B-lite).
   * The final result (and `done` frame) still carries the post-review /
   * Stage-7-repaired yaml, which supersedes this one. */
  onManifestReady?: (manifest: AssembledManifest) => void;
}

export type StructuredConfigInput = {
  rawConfig: string;
  options: Record<string, unknown>;
};

/**
 * U-A advice options (lane J2). All optional; existing positional callers are
 * unaffected. The advice port is injected from the composition root — the
 * application layer may not import infrastructure (layer-rules.yaml), so the
 * `NullDecisionAdapter` default is expressed here as a module-private port
 * with byte-identical behaviour (always `unknown/disabled`, never calls out).
 */
export interface ContextTypeAdviceOptions {
  /** Outbound advice port; defaults to the always-off adapter. */
  decisionAdvice?: DecisionAdvicePort;
  /** `JEV_CONTEXT_TYPE_MODE`. `off` (the default) never calls advice. */
  contextTypeMode?: ContextTypeAdviceMode;
  /** Minimum Jev confidence for `primary` to apply; default 0.8. */
  minConfidence?: number;
  /** Injected sink; receives one {@link ContextTypeReceipt} per advice call.
   * A sink that throws is caught and ignored. */
  receiptSink?: (receipt: ContextTypeReceipt) => void;
  /** Generation-id mint; defaults to the global `crypto.randomUUID`. */
  newGenerationId?: () => string;
}

const ALWAYS_OFF_DECISION_ADVICE: DecisionAdvicePort = {
  ask(): Promise<DecisionAdviceResult> {
    return Promise.resolve({ status: "unknown", reason: "disabled" });
  },
};

export class ExecuteStructuredConfigGenerationUseCase {
  private readonly stage3: ExecutePortMappingUseCase;
  private readonly stage4: ExecuteAdapterAssignmentUseCase;
  private readonly stage5: ExecuteManifestAssemblyUseCase;
  private readonly stage6: ExecuteValidationReviewUseCase;
  // Stage 7 (optional): GPT-4o verify-and-repair, wired only when a reviewer
  // port is provided (STAGE6_REVIEWER_API_KEY). Undefined ⇒ repair disabled and
  // the post-Stage-6 path is byte-identical to before.
  private readonly stage7?: ExecuteManifestRepairUseCase;
  private readonly transactionManager: TransactionManagerPort;
  private readonly classifyUseCase?: ClassifyContextTypeUseCase;
  private readonly decisionAdvice: DecisionAdvicePort;
  private readonly contextTypeMode: ContextTypeAdviceMode;
  private readonly minConfidence: number;
  private readonly receiptSink?: (receipt: ContextTypeReceipt) => void;
  private readonly newGenerationId: () => string;

  constructor(
    llmPort: SendStructuredRequestPort,
    transactionManager: TransactionManagerPort,
    classifyUseCase?: ClassifyContextTypeUseCase,
    escalationModel?: string,
    reviewerPort?: SendStructuredRequestPort,
    stage6Reviewer?: Stage6ReviewerConfig,
    options?: ContextTypeAdviceOptions,
  ) {
    const stage3Config = escalationModel
      ? { ...STAGE3_ESCALATION_CONFIG, escalationModel }
      : STAGE3_ESCALATION_CONFIG;
    this.stage3 = new ExecutePortMappingUseCase(llmPort, stage3Config);
    this.stage4 = new ExecuteAdapterAssignmentUseCase(llmPort);
    this.stage5 = new ExecuteManifestAssemblyUseCase();
    this.stage6 = stage6Reviewer
      ? new ExecuteValidationReviewUseCase(
          stage6Reviewer.port,
          stage6Reviewer.maxTokens,
        )
      : new ExecuteValidationReviewUseCase(llmPort);
    this.stage7 = reviewerPort
      ? new ExecuteManifestRepairUseCase(reviewerPort)
      : undefined;
    this.transactionManager = transactionManager;
    this.classifyUseCase = classifyUseCase;
    this.decisionAdvice = options?.decisionAdvice ?? ALWAYS_OFF_DECISION_ADVICE;
    this.contextTypeMode = options?.contextTypeMode ?? "off";
    this.minConfidence = options?.minConfidence ?? 0.8;
    this.receiptSink = options?.receiptSink;
    this.newGenerationId =
      options?.newGenerationId ?? (() => crypto.randomUUID());
  }

  /**
   * One batched advice request covering every flagged context (U-A): keys
   * `c0…cn`, one `choice` question per context over the five DDD context
   * types, and one field per context (`name; responsibility; aggregates;
   * value objects`) after the project identifier. Only declared fields are
   * sent; a 32 KiB overflow or secret-shape hit makes {@link buildState}
   * refuse inside the adapter, which resolves as `unknown` — the result is
   * then simply "unknown", never redacted.
   */
  /**
   * Start the advice request now (before the classifier loop) with its
   * rejection handler attached at once: a port that rejects, or throws
   * synchronously, is "no advice", never an unhandled rejection.
   */
  private dispatchContextTypeAdvice(
    config: StructuredConfig,
    flagged: AcceptedContext[],
  ): Promise<DecisionAdviceResult | null> {
    try {
      return this.decisionAdvice
        .ask(this.buildContextTypeAdviceRequest(config, flagged))
        .catch(() => null);
    } catch {
      return Promise.resolve(null);
    }
  }

  private buildContextTypeAdviceRequest(
    config: StructuredConfig,
    flagged: readonly AcceptedContext[],
  ): DecisionAdviceRequest {
    const fields: DecisionAdviceField[] = [
      { name: "project", value: config.project ?? "" },
    ];
    const questions: DecisionQuestions = {};
    flagged.forEach((ctx, index) => {
      const key = `c${index}`;
      const sourceCtx = config.bounded_contexts.find(
        (c) => c.name === ctx.name,
      );
      fields.push({
        name: key,
        value: [
          ctx.name,
          ctx.responsibility ?? "",
          `aggregates: ${(sourceCtx?.aggregates ?? [])
            .map((a) => a.name)
            .join(", ")}`,
          `value objects: ${(sourceCtx?.value_objects ?? [])
            .map((v) => v.name)
            .join(", ")}`,
        ].join("; "),
      });
      questions[key] = {
        type: "choice",
        instructions: `Classify bounded context c${index} as one DDD context type.`,
        criteria: CONTEXT_TYPE_CRITERIA,
      };
    });
    return { use: "context-type", fields, questions };
  }

  /**
   * Apply one advice result by mode (U-A): `"shadow"` changes nothing;
   * `"primary"` overrides today's type only where Jev's confidence reaches
   * `minConfidence`. Contexts that did not need review are never touched.
   * Emits exactly one {@link ContextTypeReceipt} through the injected sink;
   * a throwing sink is caught and ignored.
   */
  private applyContextTypeAdvice(
    advice: DecisionAdviceResult,
    flagged: readonly AcceptedContext[],
    todayByIndex: ReadonlyMap<
      number,
      { type: string; source: ContextTypeTodaySource }
    >,
    generationId: string,
  ): void {
    const answers = advice.status === "advised" ? advice.answers : {};

    if (this.contextTypeMode === "primary") {
      flagged.forEach((ctx, index) => {
        const answer = answers[`c${index}`];
        if (
          answer &&
          answer.type === "choice" &&
          answer.confidence >= this.minConfidence
        ) {
          ctx.type = answer.choice as AcceptedContext["type"];
        }
      });
    }

    if (!this.receiptSink) return;

    const portReceipt: DecisionReceipt =
      advice.status === "advised"
        ? advice.receipt
        : (advice.receipt ?? {
            use: "context-type",
            model: "",
            requestId: "",
            generationId: "",
            status: advice.reason,
            costMicroUsd: null,
            latencyMs: null,
          });

    const records: ContextTypeAnswerRecord[] = [];
    flagged.forEach((ctx, index) => {
      const answer = answers[`c${index}`];
      if (!answer || answer.type !== "choice") return;
      const today = todayByIndex.get(index) ?? {
        type: ctx.type,
        source: "heuristic" as const,
      };
      records.push({
        questionIndex: index,
        jevAnswer: answer.choice,
        jevConfidence: answer.confidence,
        todayAnswer: today.type,
        todaySource: today.source,
        agreement: answer.choice === today.type,
      });
    });

    try {
      this.receiptSink({
        generationId,
        mode: this.contextTypeMode,
        receipt: portReceipt,
        answers: records,
      });
    } catch {
      // A sink failure must never break the generation (invariant 4).
    }
  }

  async execute(
    rawConfig: string,
    callbacks?: StructuredConfigGenerationCallbacks,
  ): Promise<
    | {
        success: true;
        value: AssembledManifest;
        validation: ValidationReport;
        repair?: ManifestRepairSummary;
        transactionId: string;
      }
    | { success: false; error: unknown }
  > {
    // Stage 0: Parse config + build NormalizedPrompt (synchronous, deterministic)
    // Minted once per run (lane J2): shared by the Stage-2 telemetry and every
    // decision-advice receipt this run emits.
    const generationId = this.newGenerationId();
    const s0Start = Date.now();
    callbacks?.onProgress?.(0, 0);
    let config: StructuredConfig;
    let normalizedPrompt: NormalizedPrompt;
    let contextRenameWarnings: string[] = [];
    try {
      config = parseStructuredConfig(rawConfig);
      // R01 at the source: rename contexts whose names carry a banned technology
      // token (`scene-port-adapter` → `scene-port`) before anything is built
      // around them, so the clean name flows through classification, ports,
      // adapters, mappings and the gate — R01 never reaches Stage 6/7.
      contextRenameWarnings = sanitizeBannedContextNames(config).renamed.map(
        (r) =>
          `Renamed context '${r.from}' to '${r.to}' to remove the banned technology token${r.tokens.length > 1 ? "s" : ""} '${r.tokens.join("', '")}' (R01) — a context is named for a business capability, not a technical pattern.`,
      );
      normalizedPrompt = buildNormalizedPromptFromConfig(config);
    } catch (e) {
      const durationMs = Date.now() - s0Start;
      callbacks?.onError?.(
        0,
        `Failed to parse structured config: ${String(e)}`,
        durationMs,
      );
      return {
        success: false,
        error: e instanceof Error ? e : new Error(String(e)),
      };
    }
    const s0Duration = Date.now() - s0Start;
    callbacks?.onProgress?.(0, s0Duration);

    // Stage 1: Build DomainAnalysis (synchronous, deterministic)
    const s1Start = Date.now();
    callbacks?.onProgress?.(1, 0);
    const domainAnalysis = buildDomainAnalysisFromConfig(config);
    const s1Duration = Date.now() - s1Start;
    callbacks?.onProgress?.(1, s1Duration);

    // Stage 2: ClassificationResult (synchronous)
    const s2Start = Date.now();
    callbacks?.onProgress?.(2, 0);
    const classification = buildClassificationFromConfig(
      config,
      domainAnalysis,
    );
    const contextMappings = buildContextMappingsFromConfig(config);

    // LLM-enhanced classification: review low-confidence contexts
    // concurrently with the batched Jev advice request (lane J2, use U-A):
    const flagged = classification.accepted.filter((c) => c.needsTypeReview);
    const todayByIndex = new Map<
      number,
      { type: string; source: ContextTypeTodaySource }
    >();
    // Today's answer per flagged context, taken before anything can change
    // it: the heuristic's, overwritten below only by a classifier success.
    flagged.forEach((ctx, index) => {
      todayByIndex.set(index, { type: ctx.type, source: "heuristic" });
    });
    // The rejection handler is attached at dispatch, so a port that rejects
    // (or throws synchronously) while the classifier loop is still awaiting
    // is "no advice" at once, never an unhandled rejection.
    const advicePromise =
      this.contextTypeMode !== "off" && flagged.length > 0
        ? this.dispatchContextTypeAdvice(config, flagged)
        : null;

    if (this.classifyUseCase) {
      let flaggedIndex = 0;
      for (const ctx of classification.accepted) {
        if (!ctx.needsTypeReview) continue;
        const todayType = ctx.type;
        let source: ContextTypeTodaySource = "heuristic";
        try {
          const sourceCtx = config.bounded_contexts.find(
            (c) => c.name === ctx.name,
          );
          const classifyResult = await this.classifyUseCase.execute(
            {
              name: ctx.name,
              responsibility: ctx.responsibility,
              aggregates: sourceCtx?.aggregates?.map((a) => a.name),
              value_objects: sourceCtx?.value_objects?.map((v) => v.name),
            },
            config.project,
          );
          if (classifyResult.success) {
            ctx.type = classifyResult.type;
            ctx.reasoning = classifyResult.reasoning;
            source = "llm";
          }
        } catch {
          // Silently keep heuristic type on classifier failure
        }
        todayByIndex.set(flaggedIndex, {
          type: source === "llm" ? ctx.type : todayType,
          source,
        });
        ctx.needsTypeReview = false;
        flaggedIndex += 1;
      }
    }

    const adviceResult = advicePromise ? await advicePromise : null;
    if (adviceResult) {
      this.applyContextTypeAdvice(
        adviceResult,
        flagged,
        todayByIndex,
        generationId,
      );
    }

    // Stage 2 telemetry: emitted once per run (Stage 2 emitted none before
    // lane J2) so the streaming route can surface the generationId the
    // decision receipts are recorded under.
    callbacks?.onStageTelemetry?.({
      stage: 2,
      label: "Context Classification",
      durationMs: Date.now() - s2Start,
      usedLLM: this.classifyUseCase !== undefined,
      retryCount: 0,
      inputTokensEstimate: 0,
      outputTokensActual: 0,
      servedFromCache: false,
      summary: stageSummary`Classified ${classification.accepted.length} accepted contexts, ${flagged.length} flagged for type review`,
      generationId,
    });

    callbacks?.onProgress?.(2, Date.now() - s2Start);

    // Stage 3: Port Mapping — skip LLM for contexts that already declare ports
    const s3Start = Date.now();
    callbacks?.onProgress?.(3, 0);

    const preDefinedPortNames = new Set(
      config.bounded_contexts.filter(ctxHasPreDefinedPorts).map((c) => c.name),
    );
    const contextsNeedingPorts = classification.accepted.filter(
      (ctx) => !preDefinedPortNames.has(ctx.name),
    );

    let mergedPortMap: PortMap;
    let mergedContextMappings: ContextMappingEntry[];

    // Issue 3: Pre-compute filtered source mappings (removes external-system entries).
    // Include both ctx.name and ctx.short so a mapping that references either form is kept.
    const knownContextNormalNames = new Set(
      config.bounded_contexts.flatMap((ctx) => {
        const names = [normalizeContextName(ctx.name)];
        if (ctx.short) names.push(normalizeContextName(ctx.short));
        return names;
      }),
    );
    const sourceMappings = contextMappings.filter(
      (m) =>
        knownContextNormalNames.has(normalizeContextName(m.upstream)) &&
        knownContextNormalNames.has(normalizeContextName(m.downstream)),
    );

    if (contextsNeedingPorts.length > 0) {
      callbacks?.onChunk?.("Stage 3 · Port Mapping");
      // Disclose the pre-defined skips in the MIXED case — without this the
      // stage log said "Analyzing 7 bounded contexts" against a 9-context spec
      // with no hint of where the other 2 went (alvaro-ai).
      if (preDefinedPortNames.size > 0) {
        callbacks?.onChunk?.(
          `${preDefinedPortNames.size} context${
            preDefinedPortNames.size === 1 ? "" : "s"
          } with pre-defined ports from the imported spec — skipping AI for ${
            preDefinedPortNames.size === 1 ? "it" : "those"
          }: ${[...preDefinedPortNames].join(", ")}`,
        );
      }
      const partialClassification: ClassificationResult = {
        accepted: contextsNeedingPorts,
        rejected: [],
        uncertain: [],
      };
      const s3 = await this.stage3.execute(
        {
          stage0: normalizedPrompt,
          stage1: domainAnalysis,
          stage2: partialClassification,
        },
        callbacks?.onChunk,
        callbacks?.onStageTelemetry,
      );
      const s3Duration = Date.now() - s3Start;
      if (!s3.success) {
        callbacks?.onError?.(3, String(s3.error), s3Duration);
        return { success: false, error: s3.error };
      }

      // Drop entries the model echoed for grounding-only contexts (it sees the
      // full port map but was asked for a subset) — an echo would otherwise
      // duplicate a pre-defined context entry in the merge below.
      const s3Filtered = filterToRequestedContexts(
        s3.value.portMap.contexts,
        contextsNeedingPorts.map((c) => c.name),
      );
      if (s3Filtered.droppedContextNames.length > 0) {
        callbacks?.onChunk?.(
          `Ignoring ${s3Filtered.droppedContextNames.length} unrequested context entr${
            s3Filtered.droppedContextNames.length === 1 ? "y" : "ies"
          } echoed by the model: ${s3Filtered.droppedContextNames.join(", ")}`,
        );
      }

      // Issue 2: Validate every requested context produced LLM output; fall back to use_cases
      const portedContextNames = new Set(
        s3Filtered.kept.map((c) => c.contextName),
      );
      const fallbackContexts: ContextPorts[] = [];
      for (const ctx of contextsNeedingPorts) {
        if (portedContextNames.has(ctx.name)) continue;
        const useCases = lookupUseCases(config, ctx.name);
        const fallbackOut = deriveOutboundPortsFromConfig(config, ctx.name);

        let fallbackMsg = "";
        if (useCases.length > 0 && fallbackOut.length > 0) {
          fallbackMsg = `falling back to use_cases (${useCases.length} in) and derived outbound ports (${fallbackOut.length} out)`;
        } else if (useCases.length > 0) {
          fallbackMsg = `falling back to use_cases (${useCases.length} in)`;
        } else if (fallbackOut.length > 0) {
          fallbackMsg = `falling back to derived outbound ports (${fallbackOut.length} out)`;
        } else {
          fallbackMsg = "leaving empty";
        }

        // Shared-kernels are deliberately excluded from LLM port mapping
        // (type-only contracts — Stage 3 skips them, see
        // execute-port-mapping.use-case.ts). Logging "LLM returned no ports"
        // for them misread a by-design skip as a model failure (2026-08-13
        // prod run) — say what actually happened. Cosmetic only: the
        // fallbackContexts push below is unchanged either way.
        callbacks?.onChunk?.(
          ctx.type === "shared-kernel"
            ? `${ctx.name}: shared-kernel (type-only contracts) — port generation skipped by design (R09); ${fallbackMsg}`
            : `${ctx.name}: LLM returned no ports — ${fallbackMsg}`,
        );

        fallbackContexts.push({
          contextName: ctx.name,
          in: useCases.map((uc) => ({
            name: `${uc.name}Port`,
            type: inferInboundPortType(uc.name),
            description: uc.command ?? uc.name,
          })),
          out: fallbackOut,
        });
      }

      mergedPortMap = {
        contexts: [
          ...buildPreDefinedPortMap(config).contexts,
          ...s3Filtered.kept,
          ...fallbackContexts,
        ],
      };

      // Issue 3: Merge source config mappings with LLM mappings (source takes priority)
      const llmMappings = s3.value.contextMappings ?? [];
      const seenKeys = new Set(
        sourceMappings.map((m) => `${m.upstream}:${m.downstream}`),
      );
      mergedContextMappings = [
        ...sourceMappings,
        ...llmMappings.filter(
          (m) => !seenKeys.has(`${m.upstream}:${m.downstream}`),
        ),
      ];
    } else {
      if (preDefinedPortNames.size > 0) {
        callbacks?.onChunk?.(
          "Stage 3 · Port Mapping (pre-defined — skipping AI)",
        );
      }
      mergedPortMap = buildPreDefinedPortMap(config);
      mergedContextMappings = sourceMappings;
    }

    // Issue 5: Override inbound ports with deterministic use_cases derivation
    // Only for contexts that went through the LLM (not pre-defined ports)
    const contextsNeedingPortsNames = new Set(
      contextsNeedingPorts.map((c) => c.name),
    );
    for (const ctxPorts of mergedPortMap.contexts) {
      if (!contextsNeedingPortsNames.has(ctxPorts.contextName)) continue;
      const useCases = lookupUseCases(config, ctxPorts.contextName);
      if (useCases.length > 0) {
        ctxPorts.in = useCases.map((uc) => ({
          name: `${uc.name}Port`,
          type: inferInboundPortType(uc.name),
          description: uc.command ?? uc.name,
        }));
      }
    }

    callbacks?.onProgress?.(3, Date.now() - s3Start);

    // Stage 4: Adapter Assignment — skip LLM for contexts that already declare adapters
    const s4Start = Date.now();
    callbacks?.onProgress?.(4, 0);

    const preDefinedAdapterNames = new Set(
      config.bounded_contexts
        .filter(ctxHasPreDefinedAdapters)
        .map((c) => c.name),
    );
    // Multi-implementer keep-first advisories from the declared-bindings
    // resolution — surfaced with the other Stage-5 adjustments below.
    const declaredBindingAdvisories: string[] = [];
    const collectBindingAdvisory = (message: string) =>
      declaredBindingAdvisories.push(message);
    const contextsNeedingAdapters = classification.accepted.filter(
      (ctx) => !preDefinedAdapterNames.has(ctx.name),
    );

    let mergedAdapterBindings: AdapterBindings;

    if (contextsNeedingAdapters.length > 0) {
      callbacks?.onChunk?.("Stage 4 · Adapter Assignment");
      // Same disclosure as Stage 3's mixed case.
      if (preDefinedAdapterNames.size > 0) {
        callbacks?.onChunk?.(
          `${preDefinedAdapterNames.size} context${
            preDefinedAdapterNames.size === 1 ? "" : "s"
          } with pre-defined adapters from the imported spec — skipping AI for ${
            preDefinedAdapterNames.size === 1 ? "it" : "those"
          }: ${[...preDefinedAdapterNames].join(", ")}`,
        );
      }
      const partialClassification: ClassificationResult = {
        accepted: contextsNeedingAdapters,
        rejected: [],
        uncertain: [],
      };
      const variables: PromptVariables = {
        userDescription: rawConfig,
        deployment: (config.apps ?? [])
          .map((a) => a.deployment)
          .filter(Boolean)
          .join(", "),
      };
      const s4 = await this.stage4.execute(
        {
          stage0: normalizedPrompt,
          stage2: partialClassification,
          stage3: mergedPortMap,
          contextMappings: mergedContextMappings,
        },
        variables,
        callbacks?.onChunk,
        callbacks?.onStageTelemetry,
      );
      const s4Duration = Date.now() - s4Start;
      if (!s4.success) {
        callbacks?.onError?.(4, String(s4.error), s4Duration);
        return { success: false, error: s4.error };
      }
      // Same echo guard as Stage 3: an entry for a context with pre-defined
      // adapters would duplicate the pre-defined bindings entry, which is what
      // double-fed the R03 synthesizer on the alvaro-ai import (R12 stutter +
      // phantom R04).
      const s4Filtered = filterToRequestedContexts(
        s4.value.contexts,
        contextsNeedingAdapters.map((c) => c.name),
      );
      if (s4Filtered.droppedContextNames.length > 0) {
        callbacks?.onChunk?.(
          `Ignoring ${s4Filtered.droppedContextNames.length} unrequested context entr${
            s4Filtered.droppedContextNames.length === 1 ? "y" : "ies"
          } echoed by the model: ${s4Filtered.droppedContextNames.join(", ")}`,
        );
      }
      mergedAdapterBindings = {
        contexts: [
          ...buildPreDefinedAdapterBindings(
            config,
            mergedPortMap,
            collectBindingAdvisory,
          ).contexts,
          ...s4Filtered.kept,
        ],
      };
    } else {
      if (preDefinedAdapterNames.size > 0) {
        callbacks?.onChunk?.(
          "Stage 4 · Adapter Assignment (pre-defined — skipping AI)",
        );
      }
      mergedAdapterBindings = buildPreDefinedAdapterBindings(
        config,
        mergedPortMap,
        collectBindingAdvisory,
      );
    }
    callbacks?.onProgress?.(4, Date.now() - s4Start);

    // R03 invariant satisfaction at the source: a non-shared-kernel context that
    // Stage 3 left with no outbound repository port gets a default
    // <Aggregate>RepositoryPort + matching adapter (explicit type/implements).
    // Done on the merged structures Stage 6 + the Stage-7 gate actually read, so
    // R03 never reaches the reviewer and the gate never burns a self-defeating
    // add-out-port repair. Stage 5 consumes the same structures, so the port +
    // adapter also land in the rendered manifest.
    const repoSynthesis = synthesizeMissingRepositoryPorts(
      mergedPortMap,
      mergedAdapterBindings,
      classification.accepted,
    );
    mergedPortMap = repoSynthesis.portMap;
    mergedAdapterBindings = repoSynthesis.adapterBindings;
    const repositorySynthesisWarnings = repoSynthesis.synthesized.map(
      (s) =>
        `Auto-added a default repository port '${s.portName}' and adapter '${s.adapterName}' to context '${s.contextName}' — Stage 3 produced no outbound repository port (R03). Review and rename to fit your domain.`,
    );

    // R02 invariant satisfaction at the source — same rationale and placement
    // as the R03 synthesis above: done BEFORE Stage 6 so findings and the
    // rendered manifest agree by construction. Previously a context imported
    // with only driven ports kept `in: []` through Stage 6 (R02 error), and the
    // accept view's client-side auto-fixer then silently patched the YAML — the
    // user saw an R02 finding next to a manifest that visibly had the port.
    const inboundSynthesis = synthesizeMissingInboundPorts(
      mergedPortMap,
      mergedAdapterBindings,
      classification.accepted,
    );
    mergedPortMap = inboundSynthesis.portMap;
    mergedAdapterBindings = inboundSynthesis.adapterBindings;
    const inboundSynthesisWarnings = inboundSynthesis.synthesized.map(
      (s) =>
        `Auto-added a default inbound command port '${s.portName}' and adapter '${s.adapterName}' to context '${s.contextName}' — the spec declared no inbound ports (R02). Review and rename to fit your domain.`,
    );

    // R12 satisfaction at the source: Stage 4 can give the same generic adapter
    // name to multiple contexts that share a technology (e.g. StripeClientAdapter
    // in two contexts) — a real codegen collision. Dedupe AFTER the R03 synthesis
    // (so the synthesized repository adapters are covered too) and on the same
    // mergedAdapterBindings Stage 5/6 read, so the reviewer never sees a duplicate
    // and the manifest carries globally-unique names. Only the adapter NAME
    // changes; `implements` (the port reference the gate keys on) is untouched.
    const adapterDedup = dedupeAdapterNames(mergedAdapterBindings);
    mergedAdapterBindings = adapterDedup.adapterBindings;
    const adapterRenameWarnings = adapterDedup.renamed.map(
      (r) =>
        `Renamed adapter '${r.from}' in context '${r.contextName}' to '${r.to}' to keep adapter names globally unique (R12).`,
    );

    // Stage 5: Manifest Assembly (synchronous, returns AssembledManifest directly)
    const s5Start = Date.now();
    callbacks?.onProgress?.(5, 0);

    // "Stage 5 ·" warning chunks are emitted only AFTER onProgress(5, 0)
    // (review fix): the /stage NDJSON adapter stamps every chunk with the
    // CURRENT stage, which only advances on onProgress(stage, 0) — chunks
    // emitted before it go out labeled with the previous stage.
    for (const warning of repositorySynthesisWarnings) {
      callbacks?.onChunk?.(`Stage 5 · ${warning}`);
    }
    for (const warning of declaredBindingAdvisories) {
      callbacks?.onChunk?.(`Stage 5 · ${warning}`);
    }
    for (const warning of inboundSynthesisWarnings) {
      callbacks?.onChunk?.(`Stage 5 · ${warning}`);
    }
    for (const warning of adapterRenameWarnings) {
      callbacks?.onChunk?.(`Stage 5 · ${warning}`);
    }
    // R01 context renames were applied at Stage 0 (source); surface them with the
    // other deterministic adjustments so they land in the "adjustments" list.
    for (const warning of contextRenameWarnings) {
      callbacks?.onChunk?.(`Stage 5 · ${warning}`);
    }

    const assembledManifest = this.stage5.execute({
      stage0: normalizedPrompt,
      stage1: domainAnalysis,
      stage2: classification,
      stage3: mergedPortMap,
      stage4: mergedAdapterBindings,
      contextMappings: mergedContextMappings,
      apps: config.apps ?? [],
    });
    const s5Duration = Date.now() - s5Start;
    callbacks?.onProgress?.(5, s5Duration);

    // Schema-gate outcomes (enforce-manifest-schema.ts): each drop/coercion is
    // an adjustment chunk like the other Stage-5 fixes; a residual issue means
    // the accept screen's strict parse would reject the manifest — loud, never
    // swallowed.
    for (const advisory of assembledManifest.schemaAdvisories ?? []) {
      callbacks?.onChunk?.(`Stage 5 · ${advisory}`);
    }
    if (assembledManifest.schemaIssues?.length) {
      callbacks?.onChunk?.(
        `Stage 5 · ⚠ Manifest failed schema validation after sanitization: ${assembledManifest.schemaIssues.join("; ")}`,
      );
    }

    // Early-manifest hook (Part B-lite): the manifest is fully assembled here;
    // only the LLM review (Stage 6 / optional Stage 7) is still ahead. Fired
    // before Stage 6 so a streaming consumer can offer the manifest while
    // validation runs; `done` later carries the final (possibly repaired) yaml.
    callbacks?.onManifestReady?.(assembledManifest);

    // Stage 6: Validation Review
    const s6Start = Date.now();
    callbacks?.onProgress?.(6, 0);
    callbacks?.onChunk?.("Stage 6 · Validation Review");
    const s6 = await this.stage6.execute(
      {
        stage0: normalizedPrompt,
        stage1: domainAnalysis,
        stage2: classification,
        stage3: mergedPortMap,
        stage4: mergedAdapterBindings,
        stage5: assembledManifest,
        contextMappings: mergedContextMappings,
      },
      callbacks?.onChunk,
      callbacks?.onStageTelemetry,
    );
    const s6Duration = Date.now() - s6Start;
    if (!s6.success) {
      callbacks?.onError?.(6, String(s6.error), s6Duration);
      return { success: false, error: s6.error };
    }
    callbacks?.onProgress?.(6, s6Duration);

    // Stage 7 — optional GPT-4o verify-and-repair. Runs only when a reviewer
    // port is wired (STAGE6_REVIEWER_API_KEY) AND Stage 6 found errors. The
    // reviewer repairs the *manifest*; we re-assemble (stages 2–5) and accept
    // the repair only if a DETERMINISTIC structural re-count strictly reduces
    // the error count — so a repair can never regress the user's manifest and
    // the gate is immune to non-deterministic LLM noise. No second Stage-6 call.
    // Every failure mode (model error, unparseable output, no improvement)
    // falls back to the original manifest + report.
    let finalManifest = assembledManifest;
    let finalReport: ValidationReport = s6.value;
    let repair: ManifestRepairSummary | undefined;

    // Surface the auto-added repository ports as advisory warnings. Done before
    // Stage 7 so the accept path (which preserves `finalReport.warnings`) and the
    // reject path both carry them. They are warnings, not errors, so `passed` and
    // the deterministic gate are unaffected.
    const assemblyAdvisories = [
      ...contextRenameWarnings,
      ...repositorySynthesisWarnings,
      ...inboundSynthesisWarnings,
      ...declaredBindingAdvisories,
      ...adapterRenameWarnings,
      ...(assembledManifest.schemaAdvisories ?? []),
    ];
    if (assemblyAdvisories.length > 0) {
      finalReport = {
        ...finalReport,
        warnings: [...finalReport.warnings, ...assemblyAdvisories],
      };
    }

    // Single-ownership advisory: a port name owned by >1 context is a DDD smell
    // the per-context R04/R05 gate can't see. A warning to ADDRESS (not an
    // auto-fix), added before Stage 7 so it survives both report paths.
    const sharedPortWarnings = detectSharedPortOwnership(mergedPortMap);
    if (sharedPortWarnings.length > 0) {
      finalReport = {
        ...finalReport,
        warnings: [...finalReport.warnings, ...sharedPortWarnings],
      };
    }

    // Residual schema-gate issues fail the accept screen's strict parse, so
    // they are ERRORS in the report (should be unreachable — the gate's
    // sanitization covers every known LLM-derived shape). Added to finalReport
    // only: the Stage-7 gate below keys on s6.value/baselineReport, and its
    // accepted-repair report rebuild preserves non-R-code errors.
    const schemaIssueErrors = (assembledManifest.schemaIssues ?? []).map(
      (issue) => `Manifest schema violation: ${issue}`,
    );
    if (schemaIssueErrors.length > 0) {
      finalReport = {
        ...finalReport,
        errors: [...finalReport.errors, ...schemaIssueErrors],
        passed: false,
      };
    }

    // R16/R17 are unrepairable by a manifest-level repair and can't be
    // reconstructed from a name-only manifest, so compare like for like — and
    // only engage the reviewer when a REPAIRABLE error actually remains. Gating
    // on the RAW count would burn a reviewer call on an all-R16/R17 report whose
    // stripped count is already 0 and the gate could never reduce. PR #344 review.
    const baselineReport = stripReconstructionArtifacts(s6.value);
    if (this.stage7 && baselineReport.errors.length > 0) {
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
      const baselineReassembled = this.reassembleRepairedManifest(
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
      const repaired = await this.stage7.execute(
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
          const renameCount = ops.filter(
            (o) => o.op === "rename-context",
          ).length;
          if (renameCount > 0) {
            ops = ops.filter((o) => o.op !== "rename-context");
            callbacks?.onChunk?.(
              `Stage 7 · ⚠ dropped ${renameCount} unjustified rename-context op${renameCount !== 1 ? "s" : ""} (no R01 finding warrants a rename)`,
            );
          }
        }

        if (ops.length === 0) {
          callbacks?.onChunk?.(
            "Stage 7 · Repair proposed no actionable edits — keeping the original manifest",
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
              const reassembled = this.reassembleRepairedManifest(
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
                  (reassembled.manifest.parsedObject as Record<
                    string,
                    unknown
                  >) ?? {};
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
    }

    // Create transaction for the (possibly repaired) manifest
    const intentId = `spec-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    const yaml = finalManifest.yaml || "";
    const parsed =
      (finalManifest.parsedObject as Record<string, unknown>) || {};

    // Shared A2/A4 counter — reads the nested layers.* path. The previous inline
    // version read ctx.ports/ctx.adapters at the context root, so this path's
    // transaction metadata always recorded 0 ports and 0 adapters.
    const { contextCount, portCount, adapterCount } =
      countManifestEntities(parsed);

    let transaction: Awaited<ReturnType<TransactionManagerPort["begin"]>>;
    try {
      transaction = await this.transactionManager.begin(intentId, {
        intentId,
        origin: "structured-config-generation",
        yaml,
        contextCount,
        portCount,
        adapterCount,
      });
    } catch (beginError) {
      return { success: false, error: beginError };
    }

    try {
      await this.transactionManager.transition(transaction.id, "speculative");
    } catch (transitionError) {
      await this.transactionManager.rollback(transaction.id);
      return { success: false, error: transitionError };
    }

    return {
      success: true,
      value: finalManifest,
      // Surface the Stage-6 findings (re-validated when Stage 7 repaired the
      // manifest) so the route/UI can show them as an advisory review — not a
      // failure to retry.
      validation: finalReport,
      ...(repair ? { repair } : {}),
      transactionId: transaction.id,
    };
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
  private reassembleRepairedManifest(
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
      const stage1 = rekeyDomainAnalysisToManifest(
        base.stage1,
        repairedManifest,
      );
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
      const manifest = this.stage5.execute({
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
}
