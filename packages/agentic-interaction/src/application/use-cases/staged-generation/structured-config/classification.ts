import type {
  DomainAnalysis,
  ClassificationResult,
  AcceptedContext,
} from "../../../../domain/value-objects/pipeline-state";
import { normalizeContextName } from "../../../../domain/index";
import type { StructuredConfigContext, StructuredConfig } from "./types";

/**
 * Infer context type from the config.
 * Uses explicit type field if present, then name/responsibility heuristics.
 */
const SUPPORTING_KEYWORDS = [
  "notification",
  "delivery",
  "document",
  "vault",
  "storage",
  "audit",
  "logging",
  "reporting",
  "analytics",
  "monitoring",
];

// Listed as "generic" DDD categories but mapped to `supporting` because
// identity/auth/payment built in-house is a supporting capability, not
// truly generic (off-the-shelf) for this codebase.
const GENERIC_TO_SUPPORTING_KEYWORDS = [
  "identity",
  "auth",
  "authentication",
  "authorization",
  "iam",
  "payment",
  "billing-gateway",
  "email",
];

const SHARED_KERNEL_KEYWORDS = [
  "shared kernel",
  "shared-kernel",
  "shared_kernel",
  "cross-cutting",
];

export function inferContextTypeWithConfidence(ctx: StructuredConfigContext): {
  type: AcceptedContext["type"];
  confidence: number;
} {
  if ("type" in ctx && ctx.type) {
    const declared = String(ctx.type).toLowerCase();
    if (declared === "core") return { type: "core", confidence: 1.0 };
    if (declared === "supporting")
      return { type: "supporting", confidence: 1.0 };
    if (declared === "generic") return { type: "generic", confidence: 1.0 };
    if (declared === "shared-kernel" || declared === "shared_kernel")
      return { type: "shared-kernel", confidence: 1.0 };
  }

  const resp = (ctx.responsibility ?? ctx.name).toLowerCase();
  const name = ctx.name.toLowerCase();
  const matches = (kws: string[]) =>
    kws.some((kw) => name.includes(kw) || resp.includes(kw));

  if (matches(SHARED_KERNEL_KEYWORDS)) {
    return { type: "shared-kernel", confidence: 0.9 };
  }
  if (matches(GENERIC_TO_SUPPORTING_KEYWORDS)) {
    return { type: "supporting", confidence: 0.7 };
  }
  if (matches(SUPPORTING_KEYWORDS)) {
    return { type: "supporting", confidence: 0.8 };
  }
  return { type: "core", confidence: 0.4 };
}

export function inferContextType(
  ctx: StructuredConfigContext,
): AcceptedContext["type"] {
  return inferContextTypeWithConfidence(ctx).type;
}

export function buildClassificationFromConfig(
  config: StructuredConfig,
  domainAnalysis: DomainAnalysis,
): ClassificationResult {
  const accepted: AcceptedContext[] = config.bounded_contexts.map((ctx) => {
    const contextName = ctx.name;

    // Aggregate roots belonging to this context
    const normalCtxName = normalizeContextName(contextName);
    const ctxAggregateRoots = (domainAnalysis.aggregateRoots ?? [])
      .filter((ar) => normalizeContextName(ar.subdomain) === normalCtxName)
      .map((ar) => ar.name);

    // Use case names belonging to this context
    const ctxUseCaseNames = (domainAnalysis.useCases ?? [])
      .filter((uc) => normalizeContextName(uc.subdomain) === normalCtxName)
      .map((uc) => uc.name);

    // Events published by this context
    const ctxEventsPublished = ctx.events_published ?? [];

    // App-level adapter hints for this context
    const ctxApp = config.apps?.find((a) => a.name === ctx.app);
    const adapterHints = ctxApp?.responsibilities
      ? `App responsibilities: ${ctxApp.responsibilities.join(", ")}`
      : undefined;

    const { type, confidence } = inferContextTypeWithConfidence(ctx);

    return {
      name: contextName,
      type,
      responsibility: ctx.responsibility ?? ctx.description ?? ctx.name,
      reasoning:
        ctx.responsibility ?? ctx.description ?? `Context: ${ctx.name}`,
      aggregateRoots: ctxAggregateRoots,
      useCaseNames: ctxUseCaseNames,
      eventsPublished: ctxEventsPublished,
      promotedFromUncertain: false,
      needsTypeReview: confidence < 0.6,
      // Non-standard underscore-prefixed field carried through for Stage 3/4 prompt enrichment
      ...(adapterHints ? { _adapterHints: adapterHints } : {}),
    } as AcceptedContext;
  });

  return { accepted, rejected: [], uncertain: [] };
}
