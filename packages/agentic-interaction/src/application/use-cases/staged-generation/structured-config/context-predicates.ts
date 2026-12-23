import { normalizeContextName } from "../../../../domain/index";
import type {
  StructuredConfigUseCase,
  StructuredConfigContext,
  StructuredConfig,
} from "./types";

export function ctxHasPreDefinedPorts(ctx: StructuredConfigContext): boolean {
  const ports = ctx.layers?.application?.ports;
  return !!(
    (ports?.in && ports.in.length > 0) ||
    (ports?.out && ports.out.length > 0)
  );
}

export function ctxHasPreDefinedAdapters(
  ctx: StructuredConfigContext,
): boolean {
  return !!ctx.layers?.infrastructure?.adapters?.length;
}

/**
 * Shared-kernel contexts are type-only contracts; R09 forbids them owning ports
 * or adapters. Stage 3 already skips them, but an *imported* manifest can carry
 * pre-defined ports/adapters on a shared-kernel — those must not flow through
 * the manifest-format merge, or the assembled manifest contradicts its own
 * recognition (a "type-only" context that still owns SceneTypesCommandPort + a
 * repository adapter). Tolerant of the `shared_kernel` dialect spelling.
 */
export function ctxIsSharedKernel(ctx: StructuredConfigContext): boolean {
  // `ctx.type` is import/LLM-derived and only typed `string` — guard the runtime
  // shape so a malformed manifest (non-string type) can't throw on `.trim()` and
  // abort generation. (coerceContextType isn't used here: it has the same
  // unguarded `.trim()` and would miss the `shared_kernel` dialect spelling.)
  return (
    typeof ctx.type === "string" &&
    ctx.type.trim().toLowerCase().replace(/_/g, "-") === "shared-kernel"
  );
}

/**
 * A map entry may be one use case instead of a list; both read as a list. A
 * single object without a name (`Orders: {}`) is an empty placeholder.
 */
function asUseCaseList(
  entry: StructuredConfigUseCase | StructuredConfigUseCase[],
): StructuredConfigUseCase[] {
  if (Array.isArray(entry)) return entry;
  return typeof entry.name === "string" ? [entry] : [];
}

export function lookupUseCases(
  config: StructuredConfig,
  contextName: string,
): StructuredConfigUseCase[] {
  if (!config.use_cases) return [];
  // Own keys only: a context may be named like a member every object has.
  if (Object.hasOwn(config.use_cases, contextName)) {
    return asUseCaseList(config.use_cases[contextName]);
  }

  // Resolve all name aliases for this context (name + short field)
  const normalTarget = normalizeContextName(contextName);
  const ctxEntry = config.bounded_contexts.find(
    (c) =>
      normalizeContextName(c.name) === normalTarget ||
      (c.short ? normalizeContextName(c.short) === normalTarget : false),
  );

  const nameCandidates = new Set<string>([contextName]);
  if (ctxEntry) {
    nameCandidates.add(ctxEntry.name);
    if (ctxEntry.short) nameCandidates.add(ctxEntry.short);
  }
  const normalCandidates = new Set(
    [...nameCandidates].map(normalizeContextName),
  );

  for (const [key, value] of Object.entries(config.use_cases)) {
    if (
      nameCandidates.has(key) ||
      normalCandidates.has(normalizeContextName(key))
    ) {
      return asUseCaseList(value);
    }
  }
  return [];
}
