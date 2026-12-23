import type { SendStructuredRequestPort } from "@hexagen/local-llm/client";
import type {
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
import { dedupeAdapterNames } from "../../../domain/manifest/dedupe-adapter-names";
import { ExecutePortMappingUseCase } from "./execute-port-mapping.use-case";
import { ExecuteAdapterAssignmentUseCase } from "./execute-adapter-assignment.use-case";
import { ExecuteManifestAssemblyUseCase } from "./execute-manifest-assembly.use-case";
import {
  ExecuteValidationReviewUseCase,
  type Stage6ReviewerConfig,
} from "./execute-validation-review.use-case";
import { ExecuteManifestRepairUseCase } from "./execute-manifest-repair.use-case";
import type { PromptVariables } from "../../../domain/prompts/generate-manifest.prompt";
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
import { sanitizeBannedContextNames } from "./structured-config/sanitize";
import {
  detectSharedPortOwnership,
  buildPreDefinedPortMap,
  buildPreDefinedAdapterBindings,
} from "./structured-config/pre-defined-maps";
import {
  type ManifestRepairSummary,
  stripReconstructionArtifacts,
} from "./structured-config/repair-gate";
import type { StructuredConfigGenerationCallbacks } from "./structured-config/types";
import { runStage7Repair } from "./structured-config/stage7-repair";
export type {
  StructuredConfigGenerationCallbacks,
  StructuredConfigContext,
  StructuredConfig,
} from "./structured-config/types";
export { parseStructuredConfig } from "./structured-config/parse";
export {
  StructuredConfigContextLimitError,
  StructuredConfigShapeError,
} from "./structured-config/shape";
export { MAX_STRUCTURED_CONFIG_CHARS } from "./structured-config/limits";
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
      ({ finalManifest, finalReport, repair } = await runStage7Repair({
        stage7: this.stage7,
        stage5: this.stage5,
        callbacks,
        assembledManifest,
        baselineReport,
        finalReport,
        mergedPortMap,
        mergedAdapterBindings,
        normalizedPrompt,
        domainAnalysis,
      }));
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
}
